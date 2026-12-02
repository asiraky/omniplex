package thread

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/attachment"
	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/project"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/provider"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/usage"
)

// registered pairs a provider instance with the adapter that serves its
// driver. Adapters stay singletons in code — one codex adapter serves every
// codex instance — and ad is nil when the driver is unknown to this build,
// which presents as unavailable rather than failing anything.
type registered struct {
	inst provider.Instance
	ad   adapter.Adapter
}

// Manager owns the set of live actors and the provider-instance registry.
type Manager struct {
	schedulerCancel context.CancelFunc
	schedulerWG     sync.WaitGroup
	// background is the lifetime of the harness updater and the binary
	// watcher; Shutdown cancels it and waits on backgroundWG. See update.go.
	background     context.Context
	stopBackground context.CancelFunc
	backgroundWG   sync.WaitGroup
	// The updater's pacing and the watcher's interval live here rather than
	// only in constants so tests can run a pass without waiting minutes.
	updatePacing  updatePacing
	watchInterval time.Duration
	// updateMu guards the last update run per driver and whether updates are
	// on; updatesEnabled is nil until StartUpdater.
	updateMu       sync.Mutex
	updates        map[string]UpdateStatus
	updatesEnabled func() bool
	// binaryMu guards binarySeen, the identity of each driver's binary when it
	// was last looked at by the watcher or the updater.
	binaryMu      sync.Mutex
	binarySeen    map[string]string
	scheduleReady sync.Map
	store         *store.Store
	// The idle-actor sweeper; see evict.go. idleEvictAfter is how long a
	// view-only actor may sit unused before it is dropped.
	evictorCancel  context.CancelFunc
	evictorWG      sync.WaitGroup
	idleEvictAfter time.Duration
	// drivers maps adapter id to its singleton implementation.
	drivers     map[string]adapter.Adapter
	driverOrder []string
	// switchMu serialises account switches. A switch reads the thread's
	// account before the actor runs it, so two at once would both move
	// "from" the same account and the second would record an account the
	// conversation never reached.
	switchMu sync.Mutex
	// instances is keyed by instance id, never by driver: threads and the
	// wire protocol route on instance ids. instMu guards the three fields
	// below it: the registry mutates live now that instances are managed
	// from the UI, not only at startup.
	instMu        sync.RWMutex
	instances     map[string]registered
	instanceOrder []string
	secrets       *provider.SecretStore
	logf          func(string, ...any)
	// homeWarned holds the shareHome problems already logged, so a home
	// that needs a hand is reported once rather than on every probe.
	homeWarned sync.Map
	// homeConflicts holds, per instance id, the shared entries its home
	// keeps its own copy of ([]string), as the last shareHome found them.
	homeConflicts sync.Map

	// authFlows are running structured sign-in flows, keyed by flow id.
	// Ephemeral on purpose: see authflow.go.
	authMu    sync.Mutex
	authFlows map[string]*authFlow

	mu     sync.RWMutex
	actors map[string]*Actor
	// exitedFailed remembers the threads whose harness exited on a failed
	// turn, until an actor runs for them again: the list stops hearing from
	// the actor the moment it goes, and the failure would otherwise reach the
	// client as a turn that finished. Guarded by mu.
	exitedFailed map[string]bool
	// adopted holds every thread an actor has been adopted for since the
	// server started. Only the first is rebuilt after a restart; a later one
	// follows a harness that exited, and its queue is not held for it.
	adopted sync.Map
	// cardLive says whether the server still holds a card; see SetCardLive.
	// Guarded by mu.
	cardLive func(requestID string) bool
	// lifecycle serialises resume, close, and delete for a thread. Without it,
	// Close could remove an actor before it had marked the row closed and a
	// concurrent Get could spawn a second writer in that window.
	lifecycle sync.Mutex
	// leases serialises the check-then-claim of a checkout when a thread is
	// created. Whether a directory is free is read from the thread table, so
	// two concurrent creates would otherwise both see it free and both take
	// it.
	leases sync.Mutex

	// attachments is where a prompt's images are stored, so deleting a
	// thread takes its pictures with it. Nil in tests and in a server built
	// without the feature.
	attachments AttachmentPurger
	// artefacts holds what threads produced; deleting a thread deletes them.
	artefacts AttachmentPurger
	imagePath func(threadID, id string) (string, error)
	toolImage func(threadID string, data []byte) (proto.ToolContent, error)

	probeMu sync.Mutex
	probes  map[string]probeResult

	// modelsMu guards the per-instance model cache. Asking a harness what it
	// offers costs a process start, so the answer is cached and refreshed off
	// the request path: a listing never waits on one.
	modelsMu   sync.Mutex
	models     map[string]modelResult
	refreshing map[string]bool

	// diffPR holds only ranges resolved by ThreadChanges from an attached PR.
	// Per-file reads reuse them without trusting client-supplied commit ids or
	// repeating a network lookup for every expanded file.
	diffMu sync.RWMutex
	diffPR map[string]diffRange
	// modelGen invalidates listings already in flight. A recheck that cleared
	// the cache must not be overwritten seconds later by an answer read before
	// the user installed whatever they were rechecking for.
	modelGen int

	// Broadcast of thread-list changes, so presenters can refresh the sidebar.
	listMu  sync.Mutex
	listSub map[string]chan struct{}
	// Broadcast of harness changes — a model list that arrived after the
	// welcome frame — so a picker opened later shows the live catalogue
	// without the user reconnecting.
	harnessSub map[string]chan struct{}
	// Broadcast of project-registry changes. Projects rode on notifyList
	// before, which only ever sends a thread frame — so a project added,
	// edited or removed on the phone stayed on the laptop's screen until it
	// reconnected, and a removed one could still be picked in new-thread.
	projectSub map[string]chan struct{}
	// agentSub wakes on any change to an agent as the agents frame shows
	// it, its live thread, epoch and live prompt revision included.
	agentSub map[string]chan struct{}
	// agentLocks holds a *sync.Mutex per agent id (lockAgent).
	agentLocks sync.Map

	// The per-instance usage-limit cache and its broadcast. Cached in memory
	// only: quota is a live property of the account, and a stale snapshot
	// served after a restart would claim a freshness it does not have — the
	// Limits page re-reads on demand instead.
	quotaGeneration map[string]uint64
	quotaMu         sync.Mutex
	quotas          map[string]*QuotaStatus
	quotaSub        map[string]chan struct{}

	// usageScan reads the account-level Usage page out of the harnesses'
	// transcripts, keeping what it parsed between reports.
	usageScan *usage.Scanner

	// recoverCtx bounds the continuations a restart owes its threads: one
	// still waiting to retry when the server shuts down is abandoned, not
	// started against a store being closed. recoveryRetries is the wait
	// before each retry; see recovery.go.
	recoverCtx      context.Context
	recoverStop     context.CancelFunc
	recoveryRetries []time.Duration

	// startCtx is every adopted actor's start context (Actor.startCtx).
	// StopStarts cancels it, so a harness start that never answers gives up
	// rather than holding the shutdown behind it. starting counts the starts
	// under way per thread, for the shutdown to name the ones it gave up on;
	// guarded by mu.
	startCtx   context.Context
	stopStarts context.CancelCauseFunc
	// teardownCtx runs the commands of a workspace cleanup: its hook and its
	// git worktree removal. Shutdown cancels it, so a teardown stops with the
	// server rather than running on, unowned, beside the one the next start
	// takes up again.
	teardownCtx   context.Context
	stopTeardowns context.CancelFunc
	starting      map[string]int
	// shutdownWait bounds Shutdown; see shutdownWait.
	shutdownWait time.Duration
	shutdownOnce sync.Once
}

// shutdownWait is how long Shutdown waits for the harnesses to go down. A start
// is cancelled at once, but an adapter that ignores its context can still
// hold a thread; past this the server exits without it rather than wait for
// someone to kill it by hand.
const shutdownWait = 10 * time.Second

// probeTTL bounds how stale a readiness answer may be.
const probeTTL = 30 * time.Second

// modelTTL bounds how stale a model list may be. A new harness binary drops
// the list at once, whoever installed it, so this only covers what changes on
// the account's side with the same binary: a model granted or withdrawn by
// the provider. A refresh is one background process start, so being wrong
// for ten minutes is not worth saving it.
const modelTTL = 10 * time.Minute

// modelRetryTTL is how soon a listing that failed is tried again. Only the
// failure waits this short: the last good list keeps being served meanwhile,
// and a harness that cannot answer should not then be wrong for a full TTL.
const modelRetryTTL = 2 * time.Minute

// modelRefreshTimeout bounds one background listing. The adapters apply their
// own deadlines; this is the backstop for one that does not return at all.
const modelRefreshTimeout = 90 * time.Second

// probeResult is one instance's last probe. binary is the identity of the
// harness binary at the time (see binaryIdentity): a probe of a binary that
// has since been replaced describes a program that no longer exists.
type probeResult struct {
	result adapter.Availability
	at     time.Time
	binary string
}

// modelResult is one instance's last model listing. A failed attempt is cached
// too, keeping the last good list: without that, every connection would retry
// a harness that cannot answer and pay the process start each time. failed
// marks it so the retry comes after modelRetryTTL rather than modelTTL.
// binary is the identity the listing was asked of; a different binary on disk
// now has a different catalogue, whatever the clock says.
type modelResult struct {
	list   []adapter.ModelMeta
	at     time.Time
	binary string
	failed bool
}

// binaryIdentity is the identity on disk of the binary a session of this
// adapter would run now, or "" when there is no adapter or it does not say
// which binary that is. One lookup and one stat: cheap enough for every
// listing, which is what lets any update, from any source, invalidate the
// caches at once.
func binaryIdentity(ad adapter.Adapter) string {
	if ad == nil {
		return ""
	}
	exe, ok := ad.(adapter.Executable)
	if !ok {
		return ""
	}
	path, ok := exe.Executable()
	if !ok {
		return ""
	}
	return adapter.FileIdentity(path)
}

func NewManager(st *store.Store, logf func(string, ...any), ads ...adapter.Adapter) *Manager {
	m := &Manager{
		store:           st,
		drivers:         map[string]adapter.Adapter{},
		instances:       map[string]registered{},
		logf:            logf,
		actors:          map[string]*Actor{},
		exitedFailed:    map[string]bool{},
		starting:        map[string]int{},
		probes:          map[string]probeResult{},
		models:          map[string]modelResult{},
		refreshing:      map[string]bool{},
		listSub:         map[string]chan struct{}{},
		harnessSub:      map[string]chan struct{}{},
		projectSub:      map[string]chan struct{}{},
		agentSub:        map[string]chan struct{}{},
		quotas:          map[string]*QuotaStatus{},
		quotaGeneration: map[string]uint64{},
		quotaSub:        map[string]chan struct{}{},
		authFlows:       map[string]*authFlow{},
		usageScan:       usage.NewScanner(),
		recoveryRetries: recoveryRetries,
		shutdownWait:    shutdownWait,
		idleEvictAfter:  idleEvictAfter,
		updates:         map[string]UpdateStatus{},
		updatePacing:    defaultUpdatePacing,
		watchInterval:   binaryWatchInterval,
		binarySeen:      map[string]string{},
	}
	m.recoverCtx, m.recoverStop = context.WithCancel(context.Background())
	m.background, m.stopBackground = context.WithCancel(context.Background())
	m.startCtx, m.stopStarts = context.WithCancelCause(context.Background())
	m.teardownCtx, m.stopTeardowns = context.WithCancel(context.Background())
	for _, ad := range ads {
		m.drivers[ad.ID()] = ad
		m.driverOrder = append(m.driverOrder, ad.ID())
	}
	return m
}

// AttachmentPurger removes the images a thread accumulated. Narrow on
// purpose: the manager has no business knowing anything else about them.
type AttachmentPurger interface {
	PurgeThread(threadID string) error
}

// AttachmentResolver finds a stored image again by thread and id. A queued
// prompt's images come back out of the log without their host path, and the
// harness needs it when the prompt finally runs.
type AttachmentResolver interface {
	Path(threadID, id string) (path, mediaType string, err error)
}

// ToolImageKeeper stores an image a harness returned from a tool call, so the
// event names it by URL instead of carrying its bytes.
type ToolImageKeeper interface {
	PutToolImage(threadID string, data []byte) (attachment.Meta, error)
}

// SetAttachments tells the manager where prompt images live. A thread that is
// deleted takes them with it; without this they would outlive it on disk.
func (m *Manager) SetAttachments(p AttachmentPurger) {
	m.attachments = p
	if r, ok := p.(AttachmentResolver); ok {
		m.imagePath = func(threadID, id string) (string, error) {
			path, _, err := r.Path(threadID, id)
			return path, err
		}
	}
	if k, ok := p.(ToolImageKeeper); ok {
		m.toolImage = func(threadID string, data []byte) (proto.ToolContent, error) {
			meta, err := k.PutToolImage(threadID, data)
			if err != nil {
				return proto.ToolContent{}, err
			}
			served := func(id string) string {
				if id == "" {
					return ""
				}
				return "/api/threads/" + url.PathEscape(threadID) + "/attachments/" + url.PathEscape(id)
			}
			return proto.ToolContent{
				Type:      "image",
				URL:       served(meta.ID),
				ThumbURL:  served(meta.ThumbID),
				MediaType: meta.MediaType,
				Width:     meta.Width,
				Height:    meta.Height,
			}, nil
		}
	}
}

// SetArtefacts tells the manager where thread artefacts live.
func (m *Manager) SetArtefacts(p AttachmentPurger) { m.artefacts = p }

// purgeAttachments is best effort: a picture left behind must never be the
// reason a thread cannot be deleted. A private thread's scratch folder goes
// with them: nothing it made outlives it.
func (m *Manager) purgeAttachments(id string) {
	if ephemeral.Is(id) {
		if err := ephemeral.Forget(id); err != nil {
			m.logf("remove private folder for %s: %v", id, err)
		}
	}
	if m.artefacts != nil {
		if err := m.artefacts.PurgeThread(id); err != nil {
			m.logf("purge artefacts for %s: %v", id, err)
		}
	}
	if m.attachments == nil {
		return
	}
	if err := m.attachments.PurgeThread(id); err != nil {
		m.logf("purge attachments for %s: %v", id, err)
	}
}

// register adds or replaces one instance, preserving order on replacement so
// an edited entry keeps its place. Callers hold instMu.
func (m *Manager) register(reg registered) {
	if _, exists := m.instances[reg.inst.ID]; !exists {
		m.instanceOrder = append(m.instanceOrder, reg.inst.ID)
	}
	m.instances[reg.inst.ID] = reg
}

// ConfigureInstances installs the operator's configured provider instances.
// They are the whole registry: a driver with none has no account. An instance
// naming a driver this build does not have is registered anyway and presents
// as unavailable — a config written on another branch must never brick
// startup.
func (m *Manager) ConfigureInstances(instances []provider.Instance, secrets *provider.SecretStore) {
	m.instMu.Lock()
	defer m.instMu.Unlock()
	m.secrets = secrets
	m.configureLocked(instances)
}

// configureLocked layers configured instances over whatever is already
// registered. Caller holds instMu.
func (m *Manager) configureLocked(instances []provider.Instance) {
	seen := map[string]bool{}
	for _, inst := range instances {
		// An id already registered under a *different* driver is never taken
		// over: threads route on the id, and rebinding it would resume them
		// on the wrong harness. Duplicate ids within the config are a mistake
		// too; the first entry wins.
		if existing, ok := m.instances[inst.ID]; ok && (existing.inst.Driver != inst.Driver || seen[inst.ID]) {
			m.logf("provider instance %q collides with an existing %q instance; entry skipped", inst.ID, existing.inst.Driver)
			continue
		}
		seen[inst.ID] = true
		ad, known := m.drivers[inst.Driver]
		if !known {
			m.logf("provider instance %q names driver %q, which this build does not have; listing it as unavailable", inst.ID, inst.Driver)
		}
		m.register(registered{inst: inst, ad: ad})
	}
}

// envFor materialises an instance's credential overlay: plain values from the
// config, sensitive values from the secret store, at spawn (or probe) time.
// A missing secret is an error, never a silent fall-through to the ambient
// account. Every use of an account goes through here, so it is also where
// an account naming no config home is reported (warnMachineHome) and its home
// is made to share the user's configuration (shareHome).
func (m *Manager) envFor(inst provider.Instance) (map[string]string, error) {
	env, err := inst.EnvOverlay(m.secretStore())
	if err != nil {
		return nil, err
	}
	m.warnMachineHome(inst, env)
	m.shareHome(inst, env)
	return env, nil
}

// instanceFor resolves the instance a thread runs under. A thread created
// before instances existed has no ProviderInstance and resolves to the
// instance whose id is its harness's (the startup migration keeps those ids
// configured). A thread whose
// instance has since vanished, or whose instance now names a different driver,
// is refused legibly: resuming a work-account thread against a personal
// account would silently produce a different agent identity.
func (m *Manager) instanceFor(meta store.ThreadMeta) (registered, error) {
	id := meta.ProviderInstance
	if id == "" {
		id = meta.Harness
	}
	reg, ok := m.lookup(id)
	if !ok {
		return registered{}, fmt.Errorf("unknown provider instance %q", id)
	}
	if reg.inst.Driver != meta.Harness {
		return registered{}, fmt.Errorf("provider instance %q now runs driver %q, but this thread was created on %q", id, reg.inst.Driver, meta.Harness)
	}
	if reg.ad == nil {
		return registered{}, fmt.Errorf("no %q driver in this build", reg.inst.Driver)
	}
	return reg, nil
}

// cleanupAdapter is the lenient sibling of instanceFor, for workspace cleanup
// and pending restores: those paths never spawn a harness, so a thread whose
// instance has been removed from the config must still be cleanable — anything
// stricter strands it in "cleaning" forever. The adapter may be nil.
func (m *Manager) cleanupAdapter(meta store.ThreadMeta) (adapter.Adapter, map[string]string) {
	if reg, err := m.instanceFor(meta); err == nil {
		if env, envErr := m.sessionEnv(reg.inst); envErr == nil {
			return reg.ad, env
		}
		return reg.ad, nil
	}
	return m.drivers[meta.Harness], nil
}

// resolveInstance turns a create request into an instance. The instance id
// wins when given; otherwise the harness picks its primary account.
func (m *Manager) resolveInstance(instanceID, harness string) (registered, error) {
	id := instanceID
	if id == "" {
		ad, ok := m.drivers[harness]
		if !ok {
			return registered{}, fmt.Errorf("unknown harness %q", harness)
		}
		var of []registered
		for _, reg := range m.orderedInstances() {
			if reg.inst.Driver == harness {
				of = append(of, reg)
			}
		}
		i := primaryIndex(len(of), func(i int) (string, bool) { return of[i].inst.ID, of[i].inst.Enabled }, harness)
		if i < 0 {
			return registered{}, fmt.Errorf("no %s account; add one in Providers settings", ad.Meta().Name)
		}
		id = of[i].inst.ID
	}
	reg, ok := m.lookup(id)
	if !ok {
		return registered{}, fmt.Errorf("unknown provider instance %q", id)
	}
	if harness != "" && reg.inst.Driver != harness {
		return registered{}, fmt.Errorf("provider instance %q runs driver %q, not %q", id, reg.inst.Driver, harness)
	}
	if !reg.inst.Enabled {
		return registered{}, fmt.Errorf("provider instance %q is disabled", id)
	}
	if reg.ad == nil {
		return registered{}, fmt.Errorf("%s is not available: no %q driver in this build", reg.inst.DisplayName, reg.inst.Driver)
	}
	return reg, nil
}

// InstanceMeta is one provider instance as presented to a UI: the routing key,
// the driver that supplies its mark and accent, and per-instance health and
// models. Credential env never appears here — nothing about an instance's
// environment is client-bound.
type InstanceMeta struct {
	ID           string               `json:"id"`
	Driver       string               `json:"driver"`
	DisplayName  string               `json:"displayName"`
	Enabled      bool                 `json:"enabled"`
	CanLogin     bool                 `json:"canLogin,omitempty"`
	Availability adapter.Availability `json:"availability"`
	Models       []adapter.ModelMeta  `json:"models"`
	// Auth names the sign-in surface this instance offers: "flows" when the
	// adapter runs structured flows, "terminal" when its only sign-in is a
	// CLI in a terminal, "" when it has none. The methods themselves are
	// fetched on demand — answering may spawn the harness.
	Auth string `json:"auth,omitempty"`
	// Account is who the instance is signed in as, when the harness says.
	Account string `json:"account,omitempty"`
	// SameLoginAs lists the other instances of this driver signed in to the
	// same login. Two accounts that are one login share one set of limits,
	// which reads as data mixing between them unless it is said.
	SameLoginAs []string `json:"sameLoginAs,omitempty"`
	// ConfigConflicts are the shared configuration entries this account holds
	// its own copy of, so it does not see the user's. They are never
	// replaced behind its back; UseSharedConfig gives one up.
	ConfigConflicts []string `json:"configConflicts,omitempty"`
	// Env is the instance's configured environment with every sensitive
	// value redacted to its name. Saving replaces env wholesale, so an edit
	// form needs the current values to prefill — without this, a blank field
	// would silently drop a stored path. Secret values never travel.
	Env []provider.EnvVar `json:"env,omitempty"`
}

// Auth surface names for InstanceMeta.Auth.
const (
	AuthSurfaceFlows    = "flows"
	AuthSurfaceTerminal = "terminal"
)

// Harness is one registered harness plus its current readiness, as presented
// to a UI. Everything here comes from the adapter; the core adds nothing and
// interprets nothing. The driver-level fields mirror the primary account (see
// primaryIndex), or say there is none; Instances carries every account.
type Harness struct {
	adapter.HarnessMeta
	Models          []adapter.ModelMeta          `json:"models"`
	PermissionModes []adapter.PermissionModeMeta `json:"permissionModes"`
	Availability    adapter.Availability         `json:"availability"`
	Instances       []InstanceMeta               `json:"instances"`
	// ConfigFields is the driver's schema for configuring an instance — what
	// the add/edit forms render. Absent when the driver takes no configuration.
	ConfigFields []adapter.ConfigField `json:"configFields,omitempty"`
	// ModelSettings describes a per-model setting the harness itself reads,
	// so the UI can offer it beside the account instead of sending the user
	// to a config file. Absent when the driver has none.
	ModelSettings *adapter.ModelSettingsSchema `json:"modelSettings,omitempty"`
	// Update is the last background update of the harness CLI, absent until
	// one has run and while updates are off. It is how a failing updater gets
	// noticed at all.
	Update *UpdateStatus `json:"update,omitempty"`
}

// Harnesses lists every registered harness, available or not, each with its
// provider instances. An unavailable harness is listed with the reason it
// cannot start, because a silently missing harness reads as a bug — and the
// same goes for an instance whose driver this build has never heard of.
func (m *Manager) Harnesses(ctx context.Context) []Harness {
	out := make([]Harness, 0, len(m.driverOrder))
	seenDrivers := map[string]bool{}
	showUpdates := m.updatesShown()
	for _, id := range m.driverOrder {
		ad := m.drivers[id]
		seenDrivers[id] = true
		h := Harness{
			HarnessMeta:     ad.Meta(),
			Models:          ad.Models(),
			PermissionModes: ad.PermissionModes(),
			Instances:       m.instancesOf(ctx, id),
		}
		if showUpdates {
			h.Update = m.updateStatus(id)
		}
		if cfg, ok := ad.(adapter.Configurer); ok {
			h.ConfigFields = cfg.ConfigFields()
		}
		if ms, ok := ad.(adapter.ModelSettings); ok {
			schema := ms.ModelSettingsSchema()
			h.ModelSettings = &schema
		}
		// The driver-level availability and models mirror the account a
		// bare harness id starts a thread on; one instance being unhealthy
		// (or offering different models) must not speak for the others, so
		// each instance also reports its own.
		if i := primaryIndex(len(h.Instances), func(i int) (string, bool) { return h.Instances[i].ID, h.Instances[i].Enabled }, id); i >= 0 {
			h.Availability = h.Instances[i].Availability
			if len(h.Instances[i].Models) > 0 {
				h.Models = h.Instances[i].Models
			}
		} else {
			h.Availability = adapter.Unavailable("No "+h.Name+" account yet.",
				adapter.Remedy{Text: "Add account", Action: adapter.RemedyAddAccount})
		}
		out = append(out, h)
	}
	// Instances whose driver is unknown to this build still have to be
	// visible: they load, present as unavailable, and lose nothing.
	for _, reg := range m.orderedInstances() {
		if seenDrivers[reg.inst.Driver] {
			continue
		}
		seenDrivers[reg.inst.Driver] = true
		out = append(out, Harness{
			HarnessMeta:     adapter.HarnessMeta{ID: reg.inst.Driver, Name: reg.inst.Driver},
			Models:          []adapter.ModelMeta{},
			PermissionModes: []adapter.PermissionModeMeta{},
			Availability:    m.availability(ctx, reg),
			Instances:       m.instancesOf(ctx, reg.inst.Driver),
		})
	}
	return out
}

// primaryIndex picks, of a driver's n instances, the one a bare harness id
// means: the instance whose id is the driver's (the account that predates
// instances, kept by the migration) if it is enabled, else the first enabled
// one, else the first. -1 when there are none.
func primaryIndex(n int, at func(int) (id string, enabled bool), driver string) int {
	first := -1
	for i := 0; i < n; i++ {
		id, enabled := at(i)
		if enabled && id == driver {
			return i
		}
		if enabled && first < 0 {
			first = i
		}
	}
	if first < 0 && n > 0 {
		return 0
	}
	return first
}

// instancesOf lists every instance of one driver, in registration order, with
// independent availability and models. Never nil: a driver with no accounts
// lists none, not null.
func (m *Manager) instancesOf(ctx context.Context, driver string) []InstanceMeta {
	out := []InstanceMeta{}
	for _, reg := range m.orderedInstances() {
		if reg.inst.Driver != driver {
			continue
		}
		im := InstanceMeta{
			ID:          reg.inst.ID,
			Driver:      reg.inst.Driver,
			DisplayName: reg.inst.DisplayName,
			Enabled:     reg.inst.Enabled,
			CanLogin:    supportsLogin(reg.ad),
			Auth:        authSurface(reg.ad),
			Env:         redactedEnv(reg.inst.Env),
		}
		// One identity per instance per listing, shared by the probe and the
		// model cache, rather than a stat each.
		binary := binaryIdentity(reg.ad)
		im.Availability = m.availabilityOf(ctx, reg, binary)
		im.Models = m.modelsOf(reg, im.Availability, binary)
		im.Account = im.Availability.Facts[adapter.FactAccount]
		im.ConfigConflicts = m.configConflicts(reg.inst.ID)
		out = append(out, im)
	}
	logins := make([]login, len(out))
	for i, im := range out {
		logins[i] = login{id: im.ID, driver: im.Driver, email: im.Account, accountID: m.quotaAccount(im.ID)}
	}
	same := sameLogins(logins)
	for i := range out {
		out[i].SameLoginAs = same[out[i].ID]
	}
	return out
}

func supportsLogin(ad adapter.Adapter) bool {
	_, ok := ad.(adapter.Authenticator)
	return ok
}

// redactedEnv is an instance's env as a client may see it: plain values
// verbatim, sensitive ones as bare names — enough to know a secret exists and
// send the keep-marker back, never the value itself.
func redactedEnv(env []provider.EnvVar) []provider.EnvVar {
	if len(env) == 0 {
		return nil
	}
	out := make([]provider.EnvVar, 0, len(env))
	for _, v := range env {
		if v.Sensitive {
			v.Value = ""
		}
		out = append(out, v)
	}
	return out
}

// authSurface names the sign-in surface an adapter offers, for
// InstanceMeta.Auth.
func authSurface(ad adapter.Adapter) string {
	if _, ok := ad.(adapter.AuthFlows); ok {
		return AuthSurfaceFlows
	}
	if _, ok := ad.(adapter.Authenticator); ok {
		return AuthSurfaceTerminal
	}
	return ""
}

// availability caches a probe result briefly, per instance, so that listing
// harnesses on every connection does not re-run process lookups, while a user
// who installs a harness still sees it appear without restarting.
func (m *Manager) availability(ctx context.Context, reg registered) adapter.Availability {
	return m.availabilityOf(ctx, reg, binaryIdentity(reg.ad))
}

// availabilityOf is availability with the binary's identity already taken. A
// cached probe of a different binary is stale whatever its age: an update
// that swapped the binary is news the next listing should carry.
func (m *Manager) availabilityOf(ctx context.Context, reg registered, binary string) adapter.Availability {
	if reg.ad == nil {
		return adapter.Unavailable("This build has no " + strconv.Quote(reg.inst.Driver) + " driver. The configuration is kept and will work on a build that has it.")
	}
	if !reg.inst.Enabled {
		return adapter.Unavailable(reg.inst.DisplayName + " is disabled.")
	}

	m.probeMu.Lock()
	cached, ok := m.probes[reg.inst.ID]
	m.probeMu.Unlock()
	if ok && time.Since(cached.at) < probeTTL && cached.binary == binary {
		return cached.result
	}

	env, err := m.envFor(reg.inst)
	if err != nil {
		// Refusing to guess: probing (or spawning) with the ambient credential
		// in place of a missing secret would report the wrong account's health.
		return adapter.Unavailable(err.Error())
	}
	result := reg.ad.Probe(ctx, env)

	m.probeMu.Lock()
	m.probes[reg.inst.ID] = probeResult{result: result, at: time.Now(), binary: binary}
	m.probeMu.Unlock()
	// A harness answering as a different account — or as one at all, after
	// being signed out — offers a different catalogue: a signed-out Claude
	// lists API pricing and no Fable. The listing cached under the old
	// identity is wrong now, not stale, so it goes at once rather than at the
	// TTL — and so does the account's usage-limit snapshot, which belongs to
	// the old account and must never be shown under the new one.
	if ok && accountOf(cached.result) != accountOf(result) {
		m.forgetModels(reg.inst.ID)
		m.forgetQuota(reg.inst.ID)
	}
	return result
}

// accountOf is the identity a probe answered under: its readiness plus
// whatever the adapter reported about who is signed in and how. The plan
// and the auth method count too: an API key and a subscription see
// different catalogues even with no email to tell them apart.
func accountOf(a adapter.Availability) string {
	return strings.Join([]string{a.State, a.Facts[adapter.FactAccount], a.Facts["auth"], a.Facts["plan"]}, "|")
}

// forgetModels drops one instance's cached listing so the next call asks
// again, and tells clients the catalogue they hold is out of date.
func (m *Manager) forgetModels(instanceID string) {
	m.modelsMu.Lock()
	delete(m.models, instanceID)
	m.modelGen++
	m.modelsMu.Unlock()
	m.notifyHarnesses()
}

// LoginCommand is what a terminal runs to sign one instance's harness in:
// the adapter's own flow, under the instance's environment.
func (m *Manager) LoginCommand(ctx context.Context, instanceID string) (argv []string, env []string, err error) {
	reg, ok := m.lookup(instanceID)
	if !ok || reg.ad == nil {
		return nil, nil, fmt.Errorf("unknown provider instance %q", instanceID)
	}
	auth, ok := reg.ad.(adapter.Authenticator)
	if !ok {
		return nil, nil, fmt.Errorf("%s has no interactive sign-in", reg.inst.DisplayName)
	}
	overlay, err := m.envFor(reg.inst)
	if err != nil {
		return nil, nil, err
	}
	argv, env, err = auth.LoginCommand(ctx, overlay)
	if err != nil {
		return nil, nil, err
	}
	// The next listing must re-ask rather than serve the signed-out answer
	// for another TTL.
	m.probeMu.Lock()
	delete(m.probes, instanceID)
	m.probeMu.Unlock()
	return argv, env, nil
}

// RecheckHarnesses drops cached probes so the next listing re-examines the
// system. A UI calls this after telling the user to install something.
func (m *Manager) RecheckHarnesses() {
	m.probeMu.Lock()
	m.probes = map[string]probeResult{}
	m.probeMu.Unlock()
	// Model lists go with them: a user who has just installed or upgraded a
	// harness is asking about its catalogue as much as its readiness.
	m.modelsMu.Lock()
	m.models = map[string]modelResult{}
	m.modelGen++
	m.modelsMu.Unlock()
	m.notifyList()
}

// invalidateDriver is for a new binary the server noticed itself, from its own
// update or anyone else's: no client asked, so every connected one is told the
// harness list moved rather than left to find out on reconnect. Unlike
// RecheckHarnesses it touches only that driver, and it keeps the cached model
// lists, only marking them stale: dropping them would push every client the
// built-in fallback first and the real catalogue a moment later.
func (m *Manager) invalidateDriver(driver string) {
	var ids []string
	for _, reg := range m.orderedInstances() {
		if reg.inst.Driver == driver {
			ids = append(ids, reg.inst.ID)
		}
	}
	m.probeMu.Lock()
	for _, id := range ids {
		delete(m.probes, id)
	}
	m.probeMu.Unlock()
	m.modelsMu.Lock()
	for _, id := range ids {
		if r, ok := m.models[id]; ok {
			r.at = time.Time{}
			m.models[id] = r
		}
	}
	m.modelsMu.Unlock()
	m.notifyHarnesses()
}

// ExpireProbes ages every cached probe past its TTL, so the next listing asks
// every harness again. The setup screen uses it: someone who has just
// installed or signed in to a harness and pressed "Check again" should not be
// told it is still missing for another half-minute.
func (m *Manager) ExpireProbes() {
	m.probeMu.Lock()
	defer m.probeMu.Unlock()
	for id, p := range m.probes {
		p.at = time.Now().Add(-2 * probeTTL)
		m.probes[id] = p
	}
}

// expireModelsForTest ages every cached listing past its TTL. Tests use it to
// reach the refresh path without waiting out modelTTL.
func (m *Manager) expireModelsForTest() { m.ageModelsForTest(2 * modelTTL) }

// ageModelsForTest backdates every cached listing by d, so a test can stand
// between the retry backoff and the TTL.
func (m *Manager) ageModelsForTest(d time.Duration) {
	m.modelsMu.Lock()
	defer m.modelsMu.Unlock()
	for id, result := range m.models {
		result.at = result.at.Add(-d)
		m.models[id] = result
	}
}

// modelsFor serves an instance's model list from cache, falling back to the
// adapter's built-in list, and refreshes in the background when the cache is
// missing or stale. It never blocks: asking a harness costs a process start,
// and this runs on every connection and every thread-list push.
func (m *Manager) modelsFor(reg registered, avail adapter.Availability) []adapter.ModelMeta {
	return m.modelsOf(reg, avail, binaryIdentity(reg.ad))
}

// modelsOf is modelsFor with the binary's identity already taken. A list
// asked of a different binary is stale at once, but it is still what gets
// served until the new one lands: the old catalogue is closer to right than
// the adapter's fallback, and the landing notifies clients anyway.
func (m *Manager) modelsOf(reg registered, avail adapter.Availability, binary string) []adapter.ModelMeta {
	if reg.ad == nil {
		return nil
	}
	m.modelsMu.Lock()
	cached, ok := m.models[reg.inst.ID]
	ttl := modelTTL
	if cached.failed {
		ttl = modelRetryTTL
	}
	stale := !ok || time.Since(cached.at) > ttl || cached.binary != binary
	// Only one refresh per instance is in flight; the rest of the callers keep
	// serving what is cached.
	start := stale && !m.refreshing[reg.inst.ID] && avail.OK() && reg.inst.Enabled
	gen := m.modelGen
	if start {
		m.refreshing[reg.inst.ID] = true
	}
	m.modelsMu.Unlock()

	if start {
		go m.refreshModels(reg, gen, binary)
	}
	if len(cached.list) > 0 {
		return cached.list
	}
	// Nothing learned yet — or the harness could not be asked. The adapter's
	// own list is small and possibly dated, which is better than a picker with
	// nothing in it.
	return reg.ad.Models()
}

// refreshModels asks one instance's harness for its catalogue and caches the
// answer, telling connected clients when it changed. A failure is cached too,
// so a harness that cannot answer is not re-asked on every listing. binary is
// the identity taken before asking: should the binary change while the
// harness answers, the answer is recorded against the old one, and the next
// listing sees the difference and asks again.
func (m *Manager) refreshModels(reg registered, gen int, binary string) {
	ctx, cancel := context.WithTimeout(context.Background(), modelRefreshTimeout)
	defer cancel()

	var list []adapter.ModelMeta
	env, err := m.envFor(reg.inst)
	if err == nil {
		list, err = reg.ad.ListModels(ctx, env)
	}
	if err != nil {
		m.logf("models: %s: %v", reg.inst.ID, err)
	}
	now := binaryIdentity(reg.ad)

	m.modelsMu.Lock()
	defer m.modelsMu.Unlock()
	delete(m.refreshing, reg.inst.ID)
	// A recheck since this listing started means the answer predates whatever
	// the user just changed. Drop it and ask again straight away, so that one
	// click of "Check again" is enough: waiting for the next listing would
	// leave the user staring at the fallback with no way to force the issue.
	// A binary replaced mid-listing is the same: the answer came from the old
	// one, and the watcher that saw the change has already had its say.
	if gen != m.modelGen || now != binary {
		if !m.refreshing[reg.inst.ID] {
			m.refreshing[reg.inst.ID] = true
			go m.refreshModels(reg, m.modelGen, now)
		}
		return
	}
	previous := m.models[reg.inst.ID]
	if err != nil {
		// A harness that could not answer this time has not withdrawn what it
		// said last time. Keeping the last good list means a blip does not
		// silently downgrade a live catalogue to the built-in fallback. It is
		// marked failed so the retry comes after the short backoff: a list
		// that may be out of date should not stay so for a whole TTL.
		m.models[reg.inst.ID] = modelResult{list: previous.list, at: time.Now(), binary: binary, failed: true}
		return
	}
	m.models[reg.inst.ID] = modelResult{list: list, at: time.Now(), binary: binary}
	if !sameModels(previous.list, list) && len(list) > 0 {
		m.notifyHarnesses()
	}
}

func sameModels(a, b []adapter.ModelMeta) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !reflect.DeepEqual(a[i], b[i]) {
			return false
		}
	}
	return true
}

// Create starts a new thread on the named harness, under the named provider
// instance (empty means the harness's primary account; see resolveInstance).
func (m *Manager) Create(ctx context.Context, harness, instance, cwd, model, mode string) (*Actor, error) {
	reg, err := m.resolveInstance(instance, harness)
	if err != nil {
		return nil, err
	}
	env, err := m.sessionEnv(reg.inst)
	if err != nil {
		return nil, err
	}

	// Probe fresh here rather than trusting the cache: the answer decides
	// whether we are about to spawn a process, and it may have changed.
	binary := binaryIdentity(reg.ad)
	if avail := reg.ad.Probe(ctx, env); !avail.OK() {
		m.probeMu.Lock()
		m.probes[reg.inst.ID] = probeResult{result: avail, at: time.Now(), binary: binary}
		m.probeMu.Unlock()
		return nil, fmt.Errorf("%s is not available: %s", reg.inst.DisplayName, avail.Reason)
	}

	meta := store.ThreadMeta{
		ID:               uuid.NewString(),
		Cwd:              cwd,
		Harness:          reg.inst.Driver,
		ProviderInstance: reg.inst.ID,
		CreatedAt:        proto.NowMillis(),
		UpdatedAt:        proto.NowMillis(),
		Phase:            "idle",
	}
	if err := m.store.CreateThread(ctx, meta); err != nil {
		return nil, err
	}

	a, err := Start(ctx, m.store, reg.ad, meta, model, mode, env, m.logf)
	if err != nil {
		_ = m.store.DeleteThread(ctx, meta.ID)
		return nil, err
	}

	m.adopt(a)
	m.notifyList()

	return a, nil
}

type CreateProjectOptions struct {
	ProjectID string
	// Title is the name the client chose up front; empty leaves it to the
	// first prompt.
	Title   string
	Harness string
	// Instance names the provider instance; empty means the harness's default.
	Instance string
	Model    string
	Mode     string
	Effort   string
	// ServiceTier is a harness service-tier id, or "" for standard speed.
	// Unlike the settings above it has no project default to inherit: it is
	// chosen per thread or not at all.
	ServiceTier string
	// AgentSettingsExplicit means empty model/mode/effort values deliberately
	// select the harness's own defaults. False preserves inheritance for older
	// clients and direct callers that omit the fields.
	AgentSettingsExplicit bool
	Branch                string
	Workspace             string
	// FolderID scopes the thread to one folder of the project. Empty means
	// the project's only folder, or the whole project when it has several.
	FolderID string
	// BaseRef is the ref a new worktree is branched from, chosen per thread.
	// Empty defers to the folder's base branch.
	BaseRef string
	// WorkspacePath attaches the thread to a checkout that already exists
	// instead of provisioning one. It is the minority case, so it overrides
	// Workspace rather than being another value of it.
	WorkspacePath string
	// Pinned starts the thread in the sidebar's Pinned section.
	Pinned bool
	// ParentID is the thread that delegated this one; empty for a thread the
	// user started.
	ParentID string
	// AgentID makes the thread an agent's: its system prompt and compaction
	// come from the agent (see harnessExtras). Set by the agent paths only.
	AgentID string
}

// folder finds one folder of a project. An empty id means the project's only
// folder, and is refused when there is more than one to choose from.
func (m *Manager) folder(ctx context.Context, projectID, folderID string) (project.Project, project.Folder, error) {
	p, err := m.store.Project(ctx, projectID)
	if err != nil {
		return p, project.Folder{}, err
	}
	if folderID == "" {
		if len(p.Folders) == 1 {
			return p, p.Folders[0], nil
		}
		return p, project.Folder{}, fmt.Errorf("%s has %d folders; choose one", p.Name, len(p.Folders))
	}
	f, ok := p.Folder(folderID)
	if !ok {
		return p, f, fmt.Errorf("folder %s is not part of %s: %w", folderID, p.Name, store.ErrNotFound)
	}
	return p, f, nil
}

// threadFolder is the folder a thread's workspace lifecycle runs against. A
// thread scoped to the whole project has no folder of its own: it works where
// it started, with no hooks and no copy, which a bare folder at its cwd says.
func (m *Manager) threadFolder(ctx context.Context, meta store.ThreadMeta) (project.Folder, error) {
	if meta.FolderID == "" {
		return project.Folder{Path: meta.Cwd}, nil
	}
	_, f, err := m.folder(ctx, meta.ProjectID, meta.FolderID)
	return f, err
}

// CreateProject persists and returns an attachable thread immediately. Its
// workspace is prepared in the background; no harness exists before readiness.
func (m *Manager) CreateProject(ctx context.Context, o CreateProjectOptions) (*Actor, error) {
	p, err := m.store.Project(ctx, o.ProjectID)
	if err != nil {
		return nil, err
	}
	d := project.NormalizeDefaults(p.Defaults)
	if o.Harness == "" {
		o.Harness = d.Harness
	}
	// Agent settings belong to the selected harness, not only to the project's
	// default harness. Switching from Claude to Codex therefore restores this
	// project's Codex profile without leaking Claude values across.
	if !o.AgentSettingsExplicit {
		harnessDefaults := d.Harnesses[o.Harness]
		if o.Model == "" {
			o.Model = harnessDefaults.Model
		}
		if o.Mode == "" {
			o.Mode = harnessDefaults.Mode
		}
		if o.Effort == "" {
			o.Effort = harnessDefaults.Effort
		}
	}
	if o.Workspace == "" {
		o.Workspace = d.Workspace
	}
	// Attaching is what produces a borrowed lease; it is not something a
	// client may ask for by name. Anything else unrecognised would fall
	// through every guard below and land a harness in the folder with the
	// hooks still attached, so it is refused rather than interpreted.
	if o.Workspace != "local" && o.Workspace != "managed" {
		return nil, fmt.Errorf("unknown workspace mode %q", o.Workspace)
	}

	// The scope. A project with one folder has nothing to choose, so an empty
	// folder id there is that folder. With more, empty is the whole project:
	// the thread starts in the home folder and works directly in every folder.
	var f project.Folder
	scoped := o.FolderID != "" || len(p.Folders) == 1
	if scoped {
		if _, f, err = m.folder(ctx, p.ID, o.FolderID); err != nil {
			return nil, err
		}
		// A copy is a git worktree, and attaching lists git worktrees. A plain
		// folder has neither, whatever the project defaults say.
		if !f.Git {
			if strings.TrimSpace(o.WorkspacePath) != "" {
				return nil, fmt.Errorf("%s is not a git folder, so it has no copies to attach to", filepath.Base(f.Path))
			}
			o.Workspace = "local"
		}
	} else {
		if o.Workspace == "managed" || strings.TrimSpace(o.WorkspacePath) != "" {
			return nil, errors.New("a thread across the whole project works in its folders directly; choose one folder to work on a copy")
		}
		home, homeErr := ProjectHome(ctx, m.store, p.ID)
		if homeErr != nil {
			return nil, homeErr
		}
		f = project.Folder{Path: home}
	}

	reg, err := m.resolveInstance(o.Instance, o.Harness)
	if err != nil {
		return nil, err
	}
	env, err := m.sessionEnv(reg.inst)
	if err != nil {
		return nil, err
	}
	if avail := reg.ad.Probe(ctx, env); !avail.OK() {
		return nil, fmt.Errorf("%s is not available: %s", reg.inst.DisplayName, avail.Reason)
	}

	// Two websocket commands are two goroutines, and creating a thread reads
	// the workspace list before writing a row that changes it. Serialising the
	// pair keeps the busy flags a thread is created against consistent with
	// what was on disk a moment earlier.
	m.leases.Lock()
	defer m.leases.Unlock()

	cwd := f.Path
	switch {
	case !scoped:
	case strings.TrimSpace(o.WorkspacePath) != "":
		w, resolveErr := m.ResolveWorkspace(ctx, p.ID, f.ID, o.WorkspacePath)
		if resolveErr != nil {
			return nil, resolveErr
		}
		// Sharing a checkout is fine; moving into one that is being deleted is
		// not. Teardown runs outside this lock, so without this a thread
		// could attach to a directory that is seconds from being removed.
		if holder, ok := m.cleaningThreadIn(ctx, w.Path); ok {
			return nil, fmt.Errorf("%s is being cleaned up by %q", filepath.Base(w.Path), holder)
		}
		// omniplex did not create this checkout, so it must never destroy it: the
		// borrowed mode skips both hooks and the managed worktree teardown.
		cwd, o.Workspace = w.Path, "borrowed"
		if o.Branch == "" {
			o.Branch = w.Branch
		}
	case o.Workspace == "local":
		// The folder itself, which omniplex did not create and must not clean
		// up. Resolving it as a workspace still reuses the attach guard, but a
		// checkout another thread already holds is not refused. The presenter
		// warns; the user decides.
		w, resolveErr := m.ResolveWorkspace(ctx, p.ID, f.ID, f.Path)
		if resolveErr != nil {
			return nil, resolveErr
		}
		// No branch is created: the thread is on whatever the checkout is
		// already on, and reporting that is more honest than reporting a name
		// nothing acted upon.
		cwd, o.Branch = w.Path, w.Branch
	}

	// Hooks belong to provisioning. A local thread runs in the directory the
	// user already works in and a borrowed one in a checkout somebody else
	// made; neither has anything to prepare, so neither resolves a hook —
	// which also means a hook that has since been deleted cannot block the
	// one mode that would never have run it.
	var provision, deprovision string
	if o.Workspace == "managed" {
		if provision, err = project.ResolveHook(f.Path, f.Provision); err != nil && f.Provision != "" {
			return nil, fmt.Errorf("provision hook: %w", err)
		}
		if deprovision, err = project.ResolveHook(f.Path, f.Deprovision); err != nil && f.Deprovision != "" {
			return nil, fmt.Errorf("deprovision hook: %w", err)
		}
	}

	meta := store.ThreadMeta{ID: uuid.NewString(), Cwd: cwd, Harness: reg.inst.Driver, ProviderInstance: reg.inst.ID, CreatedAt: proto.NowMillis(), UpdatedAt: proto.NowMillis(), Title: normaliseTitle(o.Title), Phase: "creating", ProjectID: p.ID, FolderID: f.ID, Branch: o.Branch, Model: o.Model, Mode: o.Mode, Effort: o.Effort, ServiceTier: o.ServiceTier, WorkspaceMode: o.Workspace, BaseRef: o.BaseRef, ProvisionScript: relHook(f.Path, provision), DeprovisionScript: relHook(f.Path, deprovision), Pinned: o.Pinned, ParentID: o.ParentID, AgentID: o.AgentID}
	if err := m.store.CreateThread(ctx, meta); err != nil {
		return nil, err
	}
	a := StartPending(m.store, reg.ad, meta, env, m.logf)
	m.adopt(a)
	m.notifyList()
	go m.provision(meta, f, a)
	return a, nil
}

func relHook(root, path string) string {
	if path == "" {
		return ""
	}
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return ""
	}
	return rel
}

// SaveProject saves a project's name and thread defaults.
func (m *Manager) SaveProject(ctx context.Context, id, name string, d project.Defaults) (project.Project, error) {
	p, err := m.store.Project(ctx, id)
	if err != nil {
		return p, err
	}
	if name = strings.TrimSpace(name); name != "" {
		p.Name = name
	}
	p.Defaults = project.NormalizeDefaults(d)
	p.UpdatedAt = proto.NowMillis()
	if err := m.store.UpdateProject(ctx, p); err != nil {
		return p, err
	}
	m.notifyProjects()
	return m.store.Project(ctx, id)
}

// SaveFolder saves one folder's settings. Its path is fixed; a folder that
// moved is relocated offline with `omniplex relocate`.
func (m *Manager) SaveFolder(ctx context.Context, projectID string, f project.Folder) (project.Project, error) {
	_, current, err := m.folder(ctx, projectID, f.ID)
	if err != nil {
		return project.Project{}, err
	}
	f.Path = current.Path
	f = project.NormalizeFolder(f)
	if err := project.ValidateFolder(f); err != nil {
		return project.Project{}, err
	}
	if err := m.store.UpdateFolder(ctx, projectID, f); err != nil {
		return project.Project{}, err
	}
	m.notifyProjects()
	return m.store.Project(ctx, projectID)
}

// DeleteProject removes a project from the registry. For the project itself
// it is a registry operation and nothing more: the checkout and its
// .omniplex/project.json are left exactly as they are, so a project added
// with the wrong path can be dropped without putting anything on disk at risk.
//
// A project that still owns threads is refused rather than cascaded. Those
// threads have transcripts and, often, worktrees behind them; deleting them
// as a side effect of tidying the project list is not something anybody asked
// for. So is one with an agent not yet archived: the agent is archived first.
// An archived agent goes with its project, its threads, revisions, log and
// files with it. Its threads were closed when it was archived, and their
// workspaces released; one whose teardown failed has its worktree removed the
// way ForceDelete does. The store enforces the refusals, in the same
// transaction as the delete.
func (m *Manager) DeleteProject(ctx context.Context, id string) error {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	if err := m.store.CheckProjectDeletable(ctx, id); err != nil {
		return err
	}
	agentIDs, err := m.store.ArchivedAgentIDs(ctx, id)
	if err != nil {
		return err
	}
	threadIDs, err := m.store.ArchivedAgentThreadIDs(ctx, id)
	if err != nil {
		return err
	}
	metas := make([]store.ThreadMeta, 0, len(threadIDs))
	for _, tid := range threadIDs {
		meta, err := m.store.Thread(ctx, tid)
		if err != nil {
			return err
		}
		switch meta.Phase {
		case "closed", "cleanup_failed":
		case "cleaning":
			return fmt.Errorf("an archived agent's thread %q is still being cleaned up; try again once it is", meta.Title)
		default:
			return fmt.Errorf("an archived agent's thread %q is still open; close it first", meta.Title)
		}
		metas = append(metas, meta)
	}
	for _, meta := range metas {
		if meta.Phase != "cleanup_failed" || meta.WorkspaceMode != "managed" {
			continue
		}
		f, err := m.threadFolder(ctx, meta)
		if err != nil {
			return err
		}
		if holder, shared := m.otherThreadIn(ctx, meta.ID, meta.Cwd); shared {
			return fmt.Errorf("%s is still used by %q", filepath.Base(meta.Cwd), holder)
		}
		if err := m.removeGitWorktree(ctx, meta, f, nil, true); err != nil {
			return err
		}
	}
	for _, meta := range metas {
		if live, ok := m.Peek(meta.ID); ok {
			live.Dispose("deleting project")
		}
	}
	if err := m.store.DeleteProject(ctx, id); err != nil {
		return err
	}
	for _, meta := range metas {
		m.purgeAttachments(meta.ID)
	}
	for _, aid := range agentIDs {
		if err := os.RemoveAll(agentDir(m.store, aid)); err != nil {
			m.logf("files of agent %s: %v", aid, err)
		}
		m.agentLocks.Delete(aid)
	}
	m.notifyProjects()
	if len(metas) > 0 {
		m.notifyList()
	}
	if len(agentIDs) > 0 {
		m.notifyAgents()
	}
	return nil
}

func (m *Manager) Projects(ctx context.Context) ([]project.Project, error) {
	return m.store.ListProjects(ctx)
}

func (m *Manager) RetryProvision(ctx context.Context, id string) error {
	a, ok := m.Peek(id)
	if !ok {
		var err error
		a, err = m.Get(ctx, id)
		if err != nil {
			return err
		}
	}
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return err
	}
	if meta.Phase != "provision_failed" {
		return fmt.Errorf("thread is not awaiting provisioning")
	}
	f, err := m.threadFolder(ctx, meta)
	if err != nil {
		return err
	}
	if err := m.store.SetPhase(ctx, id, "provisioning"); err != nil {
		return err
	}
	go m.provision(meta, f, a)
	return nil
}

// ErrCleanupFailed is wrapped by CleanupWait when the teardown itself failed;
// the thread is left in cleanup_failed, and cleaning up again retries it.
var ErrCleanupFailed = errors.New("cleanup failed")

// ErrCleanupRunning is a cleanup asked for while one is already under way.
var ErrCleanupRunning = errors.New("workspace cleanup is already running")

// Teardown is what a finished cleanup did to a thread's workspace.
type Teardown struct {
	// Removed is true when the checkout was torn down: the deprovision hook
	// ran, or the worktree was removed.
	Removed bool
	// KeptFor names the thread still using the checkout when that is what
	// kept it from going.
	KeptFor string
}

// teardownResult is how the cleanup goroutine reports back to a caller that
// waits for it.
type teardownResult struct {
	Teardown
	err error
}

func (m *Manager) Cleanup(ctx context.Context, id string) error {
	_, err := m.startCleanup(ctx, id)
	return err
}

// CleanupWait is Cleanup that waits for the teardown to finish and says what
// it did. A context that ends first returns its error; the teardown carries on.
func (m *Manager) CleanupWait(ctx context.Context, id string) (Teardown, error) {
	done, err := m.startCleanup(ctx, id)
	if err != nil || done == nil {
		return Teardown{}, err
	}
	select {
	case r := <-done:
		return r.Teardown, r.err
	case <-ctx.Done():
		return Teardown{}, ctx.Err()
	}
}

// startCleanup is the part of Cleanup that runs under the lifecycle lock. The
// channel delivers the outcome of a teardown it started in the background; it
// is nil when everything was done before returning, because there was no
// workspace to tear down or it was already gone.
func (m *Manager) startCleanup(ctx context.Context, id string) (<-chan teardownResult, error) {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return nil, err
	}
	// Closing a private chat is the end of it: there is no transcript on disk
	// to come back to, so it goes rather than lingering closed.
	if meta.Private {
		return nil, m.deleteUnprojected(ctx, id)
	}
	if meta.ProjectID == "" {
		return nil, m.closeLocked(ctx, id, "closed by user")
	}
	if meta.Phase == "cleaning" {
		return nil, ErrCleanupRunning
	}
	if meta.Phase == "closed" {
		return nil, nil
	}
	f, err := m.threadFolder(ctx, meta)
	if err != nil {
		return nil, err
	}
	// Stop the harness first. A fresh, process-less actor keeps cleanup output attachable.
	if live, ok := m.Peek(id); ok {
		live.Dispose("cleaning workspace")
	}
	// A close, even one retrying a delete that failed: it ends closed.
	_ = m.store.SetCleaning(ctx, id, false, false)
	ad, env := m.cleanupAdapter(meta)
	a, err := restoreTeardown(ctx, m.store, ad, meta, env, m.logf)
	if err != nil {
		return nil, err
	}
	m.adopt(a)
	// "Clean up workspace" asks for exactly that, so a lease omniplex provisioned is
	// released; a checkout it merely borrowed still is not omniplex's to delete.
	// Buffered, so a waiter that gave up does not strand the goroutine.
	done := make(chan teardownResult, 1)
	go func() {
		t, err := m.cleanup(meta, f, a, false, meta.WorkspaceMode == "managed")
		done <- teardownResult{t, err}
	}()
	return done, nil
}

// Get returns an actor with its harness active. Commands use this path; a
// process restored for viewing is activated here on first real use.
func (m *Manager) Get(ctx context.Context, id string) (*Actor, error) {
	return m.get(ctx, id, true)
}

// View returns the attach/state surface without starting a provider process.
// Opening a transcript is a read and should stay cheap after a server restart.
func (m *Manager) View(ctx context.Context, id string) (*Actor, error) {
	return m.get(ctx, id, false)
}

func (m *Manager) get(ctx context.Context, id string, activate bool) (*Actor, error) {
	m.lifecycle.Lock()
	locked := true
	defer func() {
		if locked {
			m.lifecycle.Unlock()
		}
	}()
	release := func() {
		m.lifecycle.Unlock()
		locked = false
	}

	// The touch is made under mu, with the lookup: the evictor re-checks
	// idleness under the same lock before it forgets an actor, so one handed
	// out here cannot be evicted from under its caller.
	m.mu.RLock()
	a, ok := m.liveActor(id)
	m.mu.RUnlock()
	if ok {
		meta, err := m.store.Thread(ctx, id)
		if err != nil {
			return nil, err
		}
		release()
		return m.finishGet(ctx, a, meta, activate)
	}

	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	if a, ok := m.liveActor(id); ok { // another caller won the race
		m.mu.Unlock()
		return a, nil
	}
	m.mu.Unlock()

	var resume func()
	if meta.Phase == "closed" {
		a, err = RestoreClosed(ctx, m.store, meta, m.logf)
	} else if meta.Phase == "creating" || meta.Phase == "provisioning" || meta.Phase == "provision_failed" || meta.Phase == "cleaning" || meta.Phase == "cleanup_failed" {
		// Lenient on purpose: a pending thread must stay attachable (and
		// cleanable) even if its instance has gone from the config. Activation
		// is where a missing adapter is refused.
		ad, env := m.cleanupAdapter(meta)
		if meta.Phase == "cleaning" && meta.Deleting {
			a, err = restoreTeardown(ctx, m.store, ad, meta, env, m.logf)
		} else {
			a, err = RestorePending(ctx, m.store, ad, meta, env, m.logf)
		}
		if err == nil && (meta.Phase == "creating" || meta.Phase == "provisioning") {
			_ = m.store.SetPhase(ctx, meta.ID, "provision_failed")
			_ = a.Emit(ctx, proto.Emit(proto.WorkspaceFailed, proto.WorkspaceFailedPayload{Hook: "provision", Error: "server restarted while provisioning; retry is safe"}))
		}
		if err == nil && meta.Phase == "cleaning" && meta.Deleting {
			// A delete the last process did not finish is carried on, not
			// left for the user to find in cleanup_failed: they asked for the
			// thread to go. It starts once the actor is adopted.
			if f, ferr := m.threadFolder(ctx, meta); ferr == nil {
				resume = func() {
					m.logf("thread %s was being deleted when the server stopped; finishing the delete", meta.ID)
					go m.cleanup(meta, f, a, true, meta.DeleteWorktree)
				}
			} else {
				m.logf("resume deleting %s: %v", meta.ID, ferr)
			}
		}
		if err == nil && meta.Phase == "cleaning" && resume == nil {
			_ = m.store.SetPhase(ctx, meta.ID, "cleanup_failed")
			_ = a.Emit(ctx, proto.Emit(proto.WorkspaceCleanupFailed, proto.WorkspaceFailedPayload{Hook: "deprovision", Error: "server restarted while cleaning up; retry is safe"}))
		}
		if err == nil {
			m.notifyList()
		}
	} else {
		reg, regErr := m.instanceFor(meta)
		var env map[string]string
		if regErr == nil {
			env, regErr = m.sessionEnv(reg.inst)
		}
		if regErr != nil {
			if activate {
				return nil, regErr
			}
			// Reading and cancelling saved work must remain possible when its
			// provider credentials/configuration are unavailable.
			a, err = RestoreIdle(ctx, m.store, nil, meta, nil, m.logf)
			if err == nil {
				a.activationError = regErr
			}
		} else {
			a, err = RestoreIdle(ctx, m.store, reg.ad, meta, env, m.logf)
		}
	}
	if err != nil {
		return nil, err
	}
	m.adopt(a)
	if resume != nil {
		resume()
	}
	release()
	return m.finishGet(ctx, a, meta, activate)
}

func (m *Manager) finishGet(ctx context.Context, a *Actor, meta store.ThreadMeta, activate bool) (*Actor, error) {
	if !activate || (meta.Phase != "idle" && !interruptedPhase(meta.Phase)) {
		return a, nil
	}
	// Process startup is intentionally outside the global lifecycle lock. The
	// actor serializes duplicate activations for this thread; unrelated reads
	// must remain instant while a provider takes seconds to start.
	if err := a.ActivateResume(ctx); err != nil {
		return nil, err
	}
	if interruptedPhase(meta.Phase) {
		go m.recoverActor(a)
	}
	return a, nil
}

// Peek returns the live actor if one exists, without starting a harness.
func (m *Manager) Peek(id string) (*Actor, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	a, ok := m.actors[id]
	if ok {
		a.touch()
	}
	return a, ok
}

// liveActor is the map's actor for id, unless it has already stopped: one
// whose loop has ended but whose onExit has not yet removed it is as good as
// absent, and handing it out would strand the caller on ErrClosed and a
// subscription that closes at once. Touches what it returns. Caller holds mu.
func (m *Manager) liveActor(id string) (*Actor, bool) {
	a, ok := m.actors[id]
	if !ok {
		return nil, false
	}
	select {
	case <-a.quit:
		return nil, false
	default:
	}
	a.touch()
	return a, true
}

// adopt registers a live actor and arranges for it to be forgotten when its
// harness exits, so the next attach resumes the thread cleanly.
func (m *Manager) adopt(a *Actor) {
	a.scheduleReady = &m.scheduleReady
	m.mu.Lock()
	m.actors[a.ID] = a
	delete(m.exitedFailed, a.ID)
	m.mu.Unlock()
	_, again := m.adopted.LoadOrStore(a.ID, true)
	a.mu.Lock()
	if again {
		a.restored = false
	}
	a.onExit = m.forgetFn(a.ID, a)
	a.onPhase = m.notifyList
	a.onAgents = m.notifyAgents
	a.imagePath = m.imagePath
	a.toolImage = m.toolImage
	a.cardLive = m.liveCard
	a.startCtx = m.startCtx
	a.onStart = func(on bool) { m.noteStarting(a.ID, on) }
	a.mu.Unlock()
	m.bindQuota(a)
	select {
	case <-a.quit:
		m.mu.Lock()
		if m.actors[a.ID] == a {
			delete(m.actors, a.ID)
		}
		m.mu.Unlock()
	default:
	}
}

// bindQuota points a thread's usage-limit pushes at the account it runs
// under, captured here so an adapter's push can never be filed against the
// wrong account. A thread created before instances existed resolves to its
// harness's default. Rebound when the thread switches account.
func (m *Manager) bindQuota(a *Actor) {
	if meta, err := m.store.Thread(context.Background(), a.ID); err == nil {
		instance := meta.ProviderInstance
		if instance == "" {
			instance = meta.Harness
		}
		driver, instanceID := meta.Harness, instance
		generation := m.quotaEpoch(instanceID)
		a.mu.Lock()
		a.quotaGeneration = generation
		a.quotaSink = func(snap adapter.QuotaSnapshot) {
			m.reportQuotaAt(driver, instanceID, snap, snap.Full, &generation)
		}
		a.mu.Unlock()
	}
}

func (m *Manager) forgetFn(id string, a *Actor) func() {
	return func() {
		failed := a.TurnFailed()
		m.mu.Lock()
		if cur, ok := m.actors[id]; ok && cur == a {
			delete(m.actors, id)
			if failed {
				m.exitedFailed[id] = true
			}
		}
		m.mu.Unlock()
		m.notifyList()
	}
}

func (m *Manager) List(ctx context.Context) ([]store.ThreadMeta, error) {
	metas, err := m.store.ListThreads(ctx)
	if err != nil {
		return nil, err
	}
	// Attention is derived, never stored: a live actor answers from its
	// projection (which knows about pending permissions and questions), and a
	// thread with no actor answers from its phase — a dead actor cancelled
	// its pending requests on the way down, so the phase is the whole story.
	// TurnFailed is derived the same way but only a live actor knows it. The
	// client reads it only to classify a working → idle edge it saw live, so
	// a thread with no actor reports it only when its harness just exited on
	// the failure: that edge reaches the list after the actor has gone.
	m.mu.Lock()
	for i := range metas {
		if a, ok := m.actors[metas[i].ID]; ok {
			metas[i].Attention = a.Attention()
			metas[i].TurnFailed = a.TurnFailed()
		} else {
			metas[i].Attention = projection.AttentionForPhase(metas[i].Phase)
			metas[i].TurnFailed = m.exitedFailed[metas[i].ID]
		}
	}
	m.mu.Unlock()
	counts, err := m.store.ScheduleCounts(ctx)
	if err != nil {
		return nil, err
	}
	for i := range metas {
		metas[i].ScheduledCount = counts[metas[i].ID]
	}
	return metas, nil
}

// Close disposes a thread's harness. The log is untouched.
func (m *Manager) Close(ctx context.Context, id, reason string) error {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	return m.closeLocked(ctx, id, reason)
}

func (m *Manager) closeLocked(ctx context.Context, id, reason string) error {
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return err
	}
	m.mu.Lock()
	a, ok := m.actors[id]
	delete(m.actors, id)
	m.mu.Unlock()
	if ok {
		if meta.Phase == "closed" {
			a.Dispose(reason)
		} else {
			a.Close(reason)
		}
	} else {
		if meta.Phase != "closed" {
			if _, err := m.store.Append(ctx, id, proto.Emit(proto.ThreadClosed, proto.ThreadClosedPayload{Reason: reason})); err != nil {
				return err
			}
			if err := m.store.SetPhase(ctx, id, "closed"); err != nil {
				return err
			}
		}
		// No actor means no checkpointer to drop this thread's snapshots.
		purgeCheckpoints(ctx, meta.Cwd, id, m.logf)
	}
	m.notifyList()
	return nil
}

// deleteUnprojected deletes a thread with no project: there is no workspace
// to clean up, only the harness to stop and the rows and files to drop.
// m.lifecycle is held.
func (m *Manager) deleteUnprojected(ctx context.Context, id string) error {
	if err := m.closeLocked(ctx, id, "deleted"); err != nil {
		return err
	}
	if err := m.store.DeleteThread(ctx, id); err != nil {
		return err
	}
	m.purgeAttachments(id)
	m.notifyList()
	return nil
}

// Delete removes a thread and its log entirely. removeWorktree is the user's
// answer to the checkbox in the confirmation dialog: without it nothing on disk
// is touched, whatever mode the thread ran in.
func (m *Manager) Delete(ctx context.Context, id string, removeWorktree bool) error {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return err
	}
	// An agent's threads, archived ones included, are its log: compactions
	// point into them.
	if meta.AgentID != "" {
		return agentThreadRefusal("deleted")
	}
	if removeWorktree {
		if meta.WorkspaceMode == "local" {
			return errors.New("the main checkout is not omniplex's to remove")
		}
		// Threads may share a checkout, so the last one out is the only one
		// that may take it with them. The dialog hides the checkbox in this
		// case; a stale client could still ask.
		if holder, shared := m.otherThreadIn(ctx, id, meta.Cwd); shared {
			return fmt.Errorf("%s is still used by %q", filepath.Base(meta.Cwd), holder)
		}
	}
	if meta.Phase == "closed" {
		// A closed thread has no harness and no actor to narrate teardown,
		// but its checkout is still on disk and the user may still have asked
		// for it to go. Removing it here rather than falling through keeps the
		// checkbox meaning the same thing whatever phase the row is in.
		if removeWorktree && meta.WorkspaceMode != "local" {
			f, folderErr := m.threadFolder(ctx, meta)
			if folderErr != nil {
				return folderErr
			}
			if err := m.removeGitWorktree(ctx, meta, f, nil, true); err != nil {
				return err
			}
		}
		if err := m.store.DeleteThread(ctx, id); err != nil {
			return err
		}
		m.purgeAttachments(id)
		m.notifyList()
		return nil
	}
	if meta.ProjectID == "" {
		return m.deleteUnprojected(ctx, id)
	}
	if meta.Phase == "cleaning" {
		return ErrCleanupRunning
	}
	f, err := m.threadFolder(ctx, meta)
	if err != nil {
		return err
	}
	if live, ok := m.Peek(id); ok {
		live.Dispose("deleting thread")
	}
	// Disposing keeps the snapshots, because a disposed thread is normally
	// resumed. This one is not coming back.
	purgeCheckpoints(ctx, meta.Cwd, id, m.logf)
	// Recorded on the row before the teardown starts: news of this thread
	// wakes nobody from here, and a restart finishes the delete.
	if err := m.store.SetCleaning(ctx, id, true, removeWorktree); err != nil {
		return err
	}
	ad, env := m.cleanupAdapter(meta)
	a, err := restoreTeardown(ctx, m.store, ad, meta, env, m.logf)
	if err != nil {
		return err
	}
	m.adopt(a)
	go m.cleanup(meta, f, a, true, removeWorktree)
	return nil
}

// otherThreadIn reports a thread other than id whose checkout is the same
// directory. It is the "somebody else is still in here" test that guards
// worktree removal now that sharing is allowed. A closed thread counts: it
// still names that path, its transcript still refers to it, and it can be
// resumed — "the last thread omniplex knows of" is the question, not "the last one
// still running".
//
// Except a closed thread whose workspace was released. Its cleanup finished,
// whether or not that removed anything, and a closed thread is never reopened
// to work again — so it has let go of the path, and anything there now is
// held by whoever is still in it, or by nobody. If it counted, a parent that
// closed a child and delegated again on the branch could never close the
// second child, because the first would hold the worktree that landed at the
// same path forever. Only closed threads on this path are looked up, so the
// extra query is rare.
func (m *Manager) otherThreadIn(ctx context.Context, id, cwd string) (string, bool) {
	if strings.TrimSpace(cwd) == "" {
		return "", false
	}
	target := canonicalPath(cwd)
	threads, err := m.store.ListThreads(ctx)
	if err != nil {
		// An unreadable list is not permission to delete somebody's checkout.
		return "another thread", true
	}
	for _, s := range threads {
		if s.ID == id || s.Cwd == "" {
			continue
		}
		if canonicalPath(s.Cwd) != target {
			continue
		}
		if s.Phase == "closed" {
			// An unreadable log is treated like an unreadable list: no
			// permission to delete.
			if released, err := m.store.HasEvent(ctx, s.ID, proto.WorkspaceReleased); err == nil && released {
				continue
			}
		}
		if s.Title == "" {
			return "untitled thread", true
		}
		return s.Title, true
	}
	return "", false
}

// cleaningThreadIn reports a thread that is tearing down the given checkout.
func (m *Manager) cleaningThreadIn(ctx context.Context, cwd string) (string, bool) {
	target := canonicalPath(cwd)
	threads, err := m.store.ListThreads(ctx)
	if err != nil {
		return "", false
	}
	for _, s := range threads {
		if s.Phase != "cleaning" || s.Cwd == "" || canonicalPath(s.Cwd) != target {
			continue
		}
		if s.Title == "" {
			return "untitled thread", true
		}
		return s.Title, true
	}
	return "", false
}

// ForceDelete skips the project deprovision hook after it has failed. It only
// removes the exact recorded Git worktree, prunes Git metadata, then purges the
// transcript. The project root is never removed. An agent's thread keeps its
// transcript and is closed instead: it is the agent's log, and compactions
// point into it.
func (m *Manager) ForceDelete(ctx context.Context, id string) error {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return err
	}
	if meta.Phase != "cleanup_failed" {
		return errors.New("force delete is only available after teardown fails")
	}
	f, err := m.threadFolder(ctx, meta)
	if err != nil {
		return err
	}
	// Only a managed worktree is omniplex's to destroy. A borrowed checkout belongs
	// to whoever made it and a local thread is the user's own working
	// directory; forcing either thread away must not touch their files.
	if meta.WorkspaceMode == "managed" {
		if holder, shared := m.otherThreadIn(ctx, id, meta.Cwd); shared {
			return fmt.Errorf("%s is still used by %q", filepath.Base(meta.Cwd), holder)
		}
		if err := m.removeGitWorktree(ctx, meta, f, nil, true); err != nil {
			return err
		}
	}
	if meta.AgentID != "" {
		return m.closeLocked(ctx, id, "workspace force-removed")
	}
	if live, ok := m.Peek(id); ok {
		live.Dispose("force deleted")
	}
	if err := m.store.DeleteThread(ctx, id); err != nil {
		return err
	}
	m.purgeAttachments(id)
	m.notifyList()
	return nil
}

// noteStarting counts a harness start for id beginning or ending.
func (m *Manager) noteStarting(id string, on bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if on {
		m.starting[id]++
	} else if m.starting[id]--; m.starting[id] <= 0 {
		delete(m.starting, id)
	}
}

// StopStarts cancels every harness start under way, and every one begun
// after: each fails with errShutdown. The server calls it before closing
// anything that may be waiting on one; Shutdown calls it first too.
func (m *Manager) StopStarts() {
	m.stopStarts(errShutdown)
}

// ShuttingDown reports whether the server has begun to stop.
func (m *Manager) ShuttingDown() bool {
	return m.startCtx.Err() != nil
}

// Shutdown tears down every harness process. Threads are left resumable: the
// log is the thread, and a restart reattaches to it.
//
// Every harness start is cancelled first, and the whole teardown is bounded
// by shutdownWait. Past it, Shutdown logs the threads still starting a
// harness and returns without waiting for them. Their rows keep the phase
// they had, as a kill would leave them, so the next server resumes them.
// Only the first call does anything.
func (m *Manager) Shutdown() {
	m.shutdownOnce.Do(func() {
		if starting, gaveUp := m.shutdown(); gaveUp {
			m.logf("shutdown: gave up after %s; threads still starting a harness: %v", m.shutdownWait, starting)
		}
	})
}

// shutdown is Shutdown. gaveUp says it ran out of time, and starting is then
// the threads still starting a harness, sorted.
func (m *Manager) shutdown() (starting []string, gaveUp bool) {
	m.StopStarts()
	m.stopTeardowns()
	done := make(chan struct{})
	go func() {
		defer close(done)
		m.recoverStop()
		if m.schedulerCancel != nil {
			m.schedulerCancel()
			m.schedulerWG.Wait()
		}
		if m.evictorCancel != nil {
			m.evictorCancel()
			m.evictorWG.Wait()
		}
		if m.stopBackground != nil {
			m.stopBackground()
			m.backgroundWG.Wait()
		}
		m.lifecycle.Lock()
		defer m.lifecycle.Unlock()
		m.mu.Lock()
		actors := m.actors
		m.actors = map[string]*Actor{}
		m.mu.Unlock()
		// All at once: one harness slow to go must not keep the rest up.
		var wg sync.WaitGroup
		for _, a := range actors {
			wg.Go(func() { a.Dispose("server shutdown") })
		}
		wg.Wait()
	}()
	timer := time.NewTimer(m.shutdownWait)
	defer timer.Stop()
	select {
	case <-done:
		return nil, false
	case <-timer.C:
	}
	m.mu.RLock()
	for id := range m.starting {
		starting = append(starting, id)
	}
	m.mu.RUnlock()
	slices.Sort(starting)
	return starting, true
}

// ---- thread-list change notifications ----

func (m *Manager) SubscribeList() (string, chan struct{}) {
	id := uuid.NewString()
	ch := make(chan struct{}, 1)
	m.listMu.Lock()
	m.listSub[id] = ch
	m.listMu.Unlock()
	return id, ch
}

func (m *Manager) UnsubscribeList(id string) {
	m.listMu.Lock()
	delete(m.listSub, id)
	m.listMu.Unlock()
}

// SubscribeHarnesses registers for harness changes: a background model
// listing landing, and nothing else today.
func (m *Manager) SubscribeHarnesses() (string, chan struct{}) {
	id := uuid.NewString()
	ch := make(chan struct{}, 1)
	m.listMu.Lock()
	m.harnessSub[id] = ch
	m.listMu.Unlock()
	return id, ch
}

func (m *Manager) UnsubscribeHarnesses(id string) {
	m.listMu.Lock()
	delete(m.harnessSub, id)
	m.listMu.Unlock()
}

func (m *Manager) notifyHarnesses() {
	m.listMu.Lock()
	defer m.listMu.Unlock()
	for _, ch := range m.harnessSub {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// SubscribeProjects registers for project-registry changes: add, save,
// reload, delete. The registry is machine-level and shared across paired
// devices, so a change on one pushes the whole list to every connection.
func (m *Manager) SubscribeProjects() (string, chan struct{}) {
	id := uuid.NewString()
	ch := make(chan struct{}, 1)
	m.listMu.Lock()
	m.projectSub[id] = ch
	m.listMu.Unlock()
	return id, ch
}

func (m *Manager) UnsubscribeProjects(id string) {
	m.listMu.Lock()
	delete(m.projectSub, id)
	m.listMu.Unlock()
}

func (m *Manager) notifyProjects() {
	m.listMu.Lock()
	defer m.listMu.Unlock()
	for _, ch := range m.projectSub {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// NotifyList wakes every list subscriber; used after a title or phase change.
func (m *Manager) NotifyList() { m.notifyList() }

func (m *Manager) notifyList() {
	m.listMu.Lock()
	defer m.listMu.Unlock()
	for _, ch := range m.listSub {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}
