// Package claudecode adapts Anthropic's Claude Agent SDK to the canonical
// event model.
//
// The SDK is a TypeScript/Python library, so it is hosted in a small Node
// sidecar (see sidecar/sidecar.mjs) which this package spawns and speaks to
// over stdio. Everything that arrangement implies — locating a JS runtime,
// unpacking the bridge, finding the user's Claude Code install, process
// lifecycle — is contained in this package. Nothing outside it knows a sidecar
// exists.
package claudecode

import (
	"cmp"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/jsonrpc"
	"github.com/asiraky/omniplex/internal/procgroup"
	"github.com/asiraky/omniplex/internal/proto"
)

//go:embed sidecar/sidecar.mjs sidecar/guard.mjs sidecar/package.json
var sidecarFS embed.FS

// Adapter creates Claude sessions.
type Adapter struct {
	// ClaudePath optionally pins the Claude Code executable. Empty means
	// discover it.
	ClaudePath string

	// bundledSidecar is a standalone sidecar executable compiled into this
	// build, used when the host has no JS runtime. Empty in slim builds.
	bundledSidecar string

	once      sync.Once
	unpacked  string
	unpackErr error

	// commands is what live sessions have reported that a draft cannot read
	// off disk.
	commands commandCache
}

func New(claudePath string) *Adapter {
	return &Adapter{ClaudePath: claudePath, bundledSidecar: bundledSidecarPath()}
}

func (a *Adapter) ID() string { return "claude" }

// ConfigFields declares how an instance of Claude Code is configured.
// CLAUDE_CONFIG_DIR holds the login, so it is the isolating field; the
// user's own configuration in it is shared from ~/.claude (SharedEntries).
// An API key is the alternative credential for accounts without a
// subscription.
func (a *Adapter) ConfigFields() []adapter.ConfigField {
	return []adapter.ConfigField{
		{
			Env:         "CLAUDE_CONFIG_DIR",
			Label:       "Config directory",
			Description: "Directory holding this account's Claude Code login and conversations. Settings, CLAUDE.md, skills, agents, commands and plugins are shared from ~/.claude.",
			Placeholder: "~/.claude",
			Kind:        adapter.FieldPath,
			Isolates:    true,
		},
		{
			Env:         "ANTHROPIC_API_KEY",
			Label:       "Anthropic API key",
			Description: "Optional. Bills to the Anthropic API instead of a subscription sign-in.",
			Placeholder: "sk-ant-…",
			Kind:        adapter.FieldSecret,
		},
	}
}

func (a *Adapter) Meta() adapter.HarnessMeta {
	return adapter.HarnessMeta{
		ID:      "claude",
		Name:    "Claude Code",
		Accent:  "oklch(0.72 0.13 48)",
		DocsURL: docsURL,
		Steers:  true,
		Rewinds: true,
	}
}

// PermissionModes are the Agent SDK's PermissionMode values, verbatim: the id
// is what the sidecar passes as `permissionMode`. The SDK spells the manual
// mode `default` (the CLI alias `manual` is CLI-only), and it is what omniplex sends.
// Listed least permissive first: delegation judges a mode with no Level by
// the levelled modes either side of it (see modeRank), so dontAsk, which
// only narrows, sits by plan.
func (a *Adapter) PermissionModes() []adapter.PermissionModeMeta {
	return []adapter.PermissionModeMeta{
		{ID: "default", Label: "Manual", Description: "Ask before every edit, command, and network call", Default: true, Level: adapter.LevelAsk},
		{ID: "plan", Label: "Plan", Description: "Read and analyze only; no changes"},
		{ID: "dontAsk", Label: "Pre-approved only", Description: "Never prompt; deny anything not already allowed"},
		{ID: "acceptEdits", Label: "Accept edits", Description: "Auto-accept file edits; still ask for commands", Level: adapter.LevelEdits},
		{ID: "auto", Label: "Auto", Description: "A classifier approves routine actions; ask on risk"},
		{ID: "bypassPermissions", Label: "Bypass", Description: "Skip all permission checks", Level: adapter.LevelAll},
	}
}

// Probe reports whether a Claude session could start right now. Discovery of
// the runtime and the Claude Code install is machine-level, not per-account,
// so the instance env does not change the answer today; it is accepted so a
// future credential check can be per instance.
func (a *Adapter) Probe(ctx context.Context, env map[string]string) adapter.Availability {
	r, avail := a.resolve(ctx)
	if !avail.OK() {
		return avail
	}
	// An installed Claude Code is not a usable one: an account that is signed
	// out fails every session at start, and nothing else on this machine can
	// say so — the credential may be a file, a keychain entry, or a token in
	// this instance's env. The harness is the only authority, so ask it.
	st := authStatus(ctx, r.claudePath, env)
	switch {
	case st.known && !st.loggedIn:
		return adapter.Unavailable(
			"Claude is not signed in.",
			adapter.Remedy{Text: "Sign in", Command: "claude auth login", Action: adapter.RemedyLogin},
			adapter.Remedy{Text: "Or give this instance a CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY"},
		)
	case st.known:
		if st.email != "" {
			avail.Facts[adapter.FactAccount] = st.email
		}
		if st.subscription != "" {
			avail.Facts["plan"] = st.subscription
		}
		if st.method != "" {
			avail.Facts["auth"] = st.method
		}
	}
	return avail
}

// LoginCommand starts Claude Code's own sign-in flow, which walks the user
// through the browser and takes the code back on the terminal.
func (a *Adapter) LoginCommand(ctx context.Context, overlay map[string]string) ([]string, []string, error) {
	r, avail := a.resolve(ctx)
	if !avail.OK() {
		return nil, nil, fmt.Errorf("%s", avail.Reason)
	}
	return []string{r.claudePath, "auth", "login"}, claudeEnv(os.Environ(), overlay), nil
}

// claudeAuth is what `claude auth status` reports. known is false when the
// answer could not be read at all — an older CLI without the command — in
// which case nothing is claimed either way.
type claudeAuth struct {
	known        bool
	loggedIn     bool
	method       string
	email        string
	subscription string
}

func authStatus(ctx context.Context, claudePath string, env map[string]string) claudeAuth {
	out := runBrieflyEnv(ctx, claudeEnv(os.Environ(), env), claudePath, "auth", "status")
	var raw struct {
		LoggedIn         *bool  `json:"loggedIn"`
		AuthMethod       string `json:"authMethod"`
		Email            string `json:"email"`
		SubscriptionType string `json:"subscriptionType"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &raw); err != nil || raw.LoggedIn == nil {
		return claudeAuth{}
	}
	return claudeAuth{known: true, loggedIn: *raw.LoggedIn, method: raw.AuthMethod, email: raw.Email, subscription: raw.SubscriptionType}
}

// sidecarPath unpacks the bridge next to the user's cache once per process and
// returns its directory.
func (a *Adapter) sidecarPath() (string, error) {
	a.once.Do(func() {
		// A source build should use the checked-out bridge. The root npm
		// workspace installs its SDK dependency, and Node can resolve a hoisted
		// package from any parent node_modules directory. Distribution binaries
		// fall through to the self-contained cache extraction below.
		if dir := sourceSidecarPath(); dir != "" {
			a.unpacked = dir
			return
		}
		base, err := os.UserCacheDir()
		if err != nil {
			a.unpackErr = err
			return
		}
		dir := filepath.Join(base, "omniplex", "claude-sidecar")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			a.unpackErr = err
			return
		}
		err = fs.WalkDir(sidecarFS, "sidecar", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			data, err := sidecarFS.ReadFile(p)
			if err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(dir, filepath.Base(p)), data, 0o644)
		})
		a.unpacked, a.unpackErr = dir, err
	})
	return a.unpacked, a.unpackErr
}

func sourceSidecarPath() string {
	_, filename, _, ok := runtime.Caller(0)
	if !ok {
		return ""
	}
	dir := filepath.Join(filepath.Dir(filename), "sidecar")
	if _, err := os.Stat(filepath.Join(dir, "sidecar.mjs")); err != nil {
		return ""
	}
	if moduleInstalled(dir, "@anthropic-ai", "claude-agent-sdk") {
		return dir
	}
	return ""
}

func moduleInstalled(dir string, parts ...string) bool {
	for parent := dir; ; parent = filepath.Dir(parent) {
		candidate := append([]string{parent, "node_modules"}, parts...)
		if _, err := os.Stat(filepath.Join(candidate...)); err == nil {
			return true
		}
		next := filepath.Dir(parent)
		if next == parent {
			return false
		}
	}
}

// sidecarConfig is what the bridge needs to start a session. It is passed as
// one JSON argument so the sidecar has no bespoke flag parsing.
type sidecarConfig struct {
	// Op selects what the bridge does. Empty runs a session; "models" runs the
	// one-shot listing and exits.
	Op             string `json:"op,omitempty"`
	Cwd            string `json:"cwd"`
	Model          string `json:"model,omitempty"`
	PermissionMode string `json:"permissionMode,omitempty"`
	// AllowDangerouslySkipPermissions is the SDK's second opt-in: without it,
	// bypassPermissions is rejected both at start and on a later
	// setPermissionMode. It permits the mode; it does not enable it.
	AllowDangerouslySkipPermissions bool   `json:"allowDangerouslySkipPermissions,omitempty"`
	Effort                          string `json:"effort,omitempty"`
	// SessionID names a new conversation and Resume continues an existing
	// one. The SDK takes both only for a fork: Resume is the conversation
	// copied, ResumeAt the last entry of it kept, and SessionID the copy.
	SessionID  string `json:"sessionId,omitempty"`
	Resume     string `json:"resume,omitempty"`
	ResumeAt   string `json:"resumeSessionAt,omitempty"`
	Fork       bool   `json:"forkSession,omitempty"`
	ClaudePath string `json:"claudePath,omitempty"`
	// EnvKeys names every variable the host set on the bridge. The bridge
	// passes exactly those on to Claude Code; resolved.command fills it.
	EnvKeys []string `json:"envKeys,omitempty"`
	// MCPServers are the session's MCP servers, keyed by name as the SDK wants
	// them, without their header and env values: those travel in
	// OMNIPLEX_MCP_SECRETS (see mcp.go). AllowedTools pre-approves the tools
	// a server declares: asking a human whether the agent may show a file in
	// their own session is noise.
	MCPServers   map[string]sdkMCPServer `json:"mcpServers,omitempty"`
	AllowedTools []string                `json:"allowedTools,omitempty"`
	// DisallowedTools removes Claude Code tools from the session outright.
	DisallowedTools []string `json:"disallowedTools,omitempty"`
	// AdditionalDirectories are folders outside Cwd the agent may work in.
	AdditionalDirectories []string `json:"additionalDirectories,omitempty"`
	// Plugins load for this session only, never into the user's config.
	Plugins []sdkPlugin `json:"plugins,omitempty"`
	// Instructions become the SDK's custom system prompt. Unset, the SDK
	// sends an empty one, not Claude Code's CLI preset, and these sit on that
	// same minimal base.
	Instructions string `json:"instructions,omitempty"`
	// PromptSuggestions is the SDK option of the same name: after a turn the
	// harness sends one prompt_suggestion, its guess at the next prompt.
	PromptSuggestions bool `json:"promptSuggestions,omitempty"`
	// Ephemeral turns off the SDK's session file (persistSession: false):
	// for a private thread whose transcript cannot be kept in memory.
	Ephemeral bool `json:"ephemeral,omitempty"`
	// Settings is the SDK's inline settings option, which Claude Code layers
	// over the user's own (see compactSettings).
	Settings json.RawMessage `json:"settings,omitempty"`
}

// sdkPlugin is the SDK's local plugin option: a folder holding
// .claude-plugin/plugin.json and the plugin's skills.
type sdkPlugin struct {
	Type string `json:"type"`
	Path string `json:"path"`
}

// conversationID resolves which Claude conversation a CreateSession call names
// or resumes. omniplex names the conversation at start — the same id starts a
// session and later resumes it, so a server restart continues the conversation
// rather than starting blank. But the name is not immutable: Claude Code
// rotates its conversation id in place (/clear starts a new conversation under
// a new id inside the same process), and the rotated id — reported back
// through session.config_changed and replayed into the projection — is the
// conversation this session actually is now. Resuming the original id after a
// rotation would resurrect a cleared conversation and strand the live one.
func conversationID(o adapter.CreateOptions) string {
	if o.Resume && o.HarnessSessionID != "" {
		return o.HarnessSessionID
	}
	if o.ThreadID != "" {
		// Claude takes only a uuid, which a private thread's id is under its mark.
		return ephemeral.Bare(o.ThreadID)
	}
	return uuid.NewString()
}

func (a *Adapter) CreateSession(ctx context.Context, host adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	r, avail := a.resolve(ctx)
	if !avail.OK() {
		return nil, fmt.Errorf("claude is unavailable: %s", avail.Reason)
	}

	configDir := claudeConfigDir(o.Cwd, o.Env)
	sweepPrivateLinks(configDir)
	// A private thread keeps its transcript in memory, through a link from
	// Claude's config folder. One whose folder is somewhere else, which
	// nothing makes, keeps none.
	noTranscript := false
	if o.Ephemeral {
		linked, err := privateTranscripts(configDir, o.Cwd)
		if err != nil {
			return nil, fmt.Errorf("keep the private chat's transcript in memory: %w", err)
		}
		noTranscript = !linked
	}

	conv := conversation{id: conversationID(o)}
	if o.Resume {
		conv = parseConversation(conversationID(o))
		// A rewind's conversation is only written once it carries a turn.
		// Until then it is started from what it was cut from; after, it is
		// an ordinary conversation, whatever the id still says.
		if conv.pending() && conversationOnDisk(configDir, o.Cwd, conv.id) {
			conv = conversation{id: conv.id}
		}
		conv.resume = !conv.pending()
	}
	// Resuming alone would run on the prompt the transcript pinned at the
	// first request, not the one this restart is for. A private thread is
	// never restarted, and keeps no transcript on disk to rewrite.
	if o.Resume && o.Restart && !o.Ephemeral {
		if err := restartPrompt(configDir, o.Cwd, conversationID(o), o.Instructions); err != nil {
			return nil, err
		}
	}

	cfg := sidecarConfig{
		Cwd:            o.Cwd,
		Model:          o.Model,
		PermissionMode: o.Mode,
		// Always allowed as an *option* (the CLI's
		// --allow-dangerously-skip-permissions semantics), never enabled by it:
		// the SDK rejects bypassPermissions — at start or via a mid-session
		// setPermissionMode — unless this was set at launch. Bypass is a mode
		// like any other here: picking it is the whole decision, so omniplex adds no
		// gate of its own on top of the SDK's own refusals.
		AllowDangerouslySkipPermissions: true,
		Effort:                          o.Effort,
		ClaudePath:                      r.claudePath,
		AdditionalDirectories:           o.ExtraDirs,
		Instructions:                    o.Instructions,
		Ephemeral:                       noTranscript,
		PromptSuggestions:               o.SuggestPrompts,
		Settings:                        compactSettings(o.CompactInstructionsFile),
		// Claude Code's own timers live only as long as the session; a
		// restart drops them. Omniplex's schedule tool survives one, so it
		// is the only way an agent gets to do something later.
		DisallowedTools: []string{"CronCreate", "CronDelete", "ScheduleWakeup"},
	}
	servers, secrets, err := sidecarMCP(o.MCPServers)
	if err != nil {
		return nil, err
	}
	cfg.MCPServers, cfg.AllowedTools = servers, mcpAllowedTools(o.MCPServers)
	for _, p := range o.Plugins {
		cfg.Plugins = append(cfg.Plugins, sdkPlugin{Type: "local", Path: p})
	}
	// The 1M context window is a process-start choice, not a runtime one: the
	// CLI decides it from CLAUDE_CODE_DISABLE_1M_CONTEXT when it boots, and no
	// control call changes it after. It is 1M by default on accounts that have
	// it, which is expensive and rarely wanted, so omniplex opts in explicitly: a
	// session runs 1M only when its model id carries the "[1m]" tag, and 200k
	// otherwise. That makes the tag the real switch and 200k the default.
	var extra []string
	if !strings.Contains(o.Model, "[1m]") {
		extra = append(extra, "CLAUDE_CODE_DISABLE_1M_CONTEXT=1")
	}
	if secrets != "" {
		extra = append(extra, mcpSecretsEnv+"="+secrets)
	}
	if kv := mcpToolTimeout(o.MCPServers, o.Env); kv != "" {
		extra = append(extra, kv)
	}
	agentEnv, err := agentEnv(o)
	if err != nil {
		return nil, err
	}
	extra = append(extra, agentEnv...)
	taskEnv := o.Env
	if o.Ephemeral {
		penv, err := privateEnv(o.Cwd)
		if err != nil {
			return nil, err
		}
		if penv != nil {
			taskEnv = maps.Clone(o.Env)
			if taskEnv == nil {
				taskEnv = map[string]string{}
			}
		}
		for k, v := range penv {
			extra = append(extra, k+"="+v)
			taskEnv[k] = v
		}
	}

	s := &session{
		host:             host,
		launch:           launch{r: r, cfg: cfg, env: o.Env, extra: extra},
		cwd:              o.Cwd,
		configDir:        configDir,
		accountFile:      claudeJSON(o.Env),
		taskRoot:         claudeTaskRoot(o.Cwd, taskEnv),
		commands:         &a.commands,
		harnessSessionID: conv.String(),
		model:            o.Model,
		// The window was fixed above, from this id, when the process booted.
		// Remembering the answer is what lets the fallback meter stay right
		// after init overwrites the model with the bare id the harness reports
		// — and after a mid-session model switch, which cannot move it.
		oneM:    strings.Contains(o.Model, "[1m]"),
		effort:  o.Effort,
		events:  make(chan proto.Emission, 256),
		streams: map[string]*stream{},
		steers:  map[string]bool{},
		done:    make(chan struct{}),
		lastGen: 1,
		// Only an agent's thread keeps a compaction log, so only it pays
		// for reading the transcript.
		epochDetail: o.CompactInstructionsFile != "",
		// A resumed agent reads both again: the process that ran before may
		// have stopped short of reading them. Filing a detail twice is
		// harmless, since it fills the same rows with the same text.
		startDetail: o.CompactInstructionsFile != "",
		compacted:   o.CompactInstructionsFile != "" && o.Resume,
	}
	conv.apply(&cfg)
	if _, err := s.startBridge(cfg, conv.id, 1, true); err != nil {
		return nil, err
	}

	s.emit(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{
		HarnessSessionID: s.harnessSessionID,
	}))

	return s, nil
}

// launch is what starting the bridge again needs: the resolved runtime and
// the session's settings as they were at start. A rewind starts a second
// bridge from it, with the conversation fields and the live settings filled
// in.
type launch struct {
	r     resolved
	cfg   sidecarConfig
	env   map[string]string
	extra []string
}

// bridge is one running sidecar process. A session has one at a time; a rewind
// starts another and swaps it in. gen is which one it is: anything the
// process says once it has been replaced is ignored.
type bridge struct {
	gen   uint64
	proc  *adapter.Process
	tree  procgroup.Group
	conn  *jsonrpc.Conn
	stdin io.WriteCloser

	mu    sync.Mutex
	fatal string // the last fatal it sent while it was not the session's
}

// startBridge spawns a sidecar with cfg. With adopt it is the session's from
// its first byte. Otherwise it waits to be swapped in (Rewind): until then its
// notifications are dropped but for a fatal, which it keeps, it is asked
// nothing, and nothing watches for it exiting.
func (s *session) startBridge(cfg sidecarConfig, name string, gen uint64, adopt bool) (*bridge, error) {
	// The instance's overlay over the ambient environment is the entire
	// credential mechanism: CLAUDE_CONFIG_DIR, CLAUDE_CODE_OAUTH_TOKEN, or
	// ANTHROPIC_API_KEY select the account per process. The session outlives
	// this call, so the command is not bound to a ctx.
	cmd, err := s.launch.r.command(context.Background(), cfg, s.launch.env, s.launch.extra...)
	if err != nil {
		return nil, err
	}
	cmd.Dir = cfg.Cwd

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	// The whole tree, not just the bridge: shells, dev servers and browsers
	// the agent starts must end with the session.
	tree := procgroup.Attach(cmd, "claude-"+name)
	if err := cmd.Start(); err != nil {
		tree.Kill()
		return nil, fmt.Errorf("start claude bridge: %w", err)
	}
	b := &bridge{gen: gen, tree: tree, stdin: stdin}
	b.proc = adapter.WatchProcess(cmd, stderr, s.host.Logf, "claude bridge")
	// The read loop starts inside NewConn, and its handlers ask whether this
	// is the session's bridge; holding procMu until it is makes them wait.
	if adopt {
		s.procMu.Lock()
	}
	b.conn = jsonrpc.NewConn(stdout, stdin,
		func(ctx context.Context, method string, params json.RawMessage) (any, error) {
			if !s.isCurrent(gen) {
				return nil, errors.New("this claude bridge has been replaced")
			}
			return s.handleRequest(ctx, method, params)
		},
		func(method string, params json.RawMessage) {
			if s.isCurrent(gen) {
				s.handleNotification(method, params)
				return
			}
			if method == "fatal" {
				var p struct {
					Message string `json:"message"`
				}
				_ = json.Unmarshal(params, &p)
				if p.Message != "session ended" {
					b.mu.Lock()
					b.fatal = p.Message
					b.mu.Unlock()
				}
			}
		},
		s.host.Logf)
	if adopt {
		s.install(b)
		s.procMu.Unlock()
		go s.watchExit(b.conn, gen)
	}
	return b, nil
}

// install makes b the session's bridge. procMu must be held.
func (s *session) install(b *bridge) {
	s.proc, s.tree, s.conn, s.stdin, s.gen = b.proc, b.tree, b.conn, b.stdin, b.gen
}

func (s *session) isCurrent(gen uint64) bool {
	s.procMu.Lock()
	defer s.procMu.Unlock()
	return s.gen == gen
}

// rpc is the current bridge's connection.
func (s *session) rpc() *jsonrpc.Conn {
	s.procMu.Lock()
	defer s.procMu.Unlock()
	return s.conn
}

// stop ends a bridge: stdin EOF is the sidecar's signal to exit, taking Claude
// Code with it; the kills are a backstop for a wedged process.
func (b *bridge) stop() {
	if b.stdin != nil {
		_ = b.stdin.Close()
	}
	if b.proc != nil {
		b.proc.Kill(b.tree)
		_ = b.proc.Wait()
	}
}

// block tracks one streaming content block of the current assistant message.
type block struct {
	kind    string // text | thinking | tool_use
	blockID string
	toolID  string
	name    string
}

// stream is one message stream's state. There can be several at once: the main
// conversation, plus one per running subagent, each keyed by the Task call
// that spawned it — parallel Tasks interleave their events, and a shared block
// map would let one agent's message_start reset another's mid-flight.
type stream struct {
	messageID string
	blocks    map[int]*block
}

type session struct {
	host adapter.HostServices
	// launch is how the bridge was started, kept current with the mode, model
	// and effort the session has moved to since, for a rewind to start the
	// next one from. Guarded by mu.
	launch launch
	// The running bridge, guarded by procMu: a rewind replaces it. gen is
	// its generation; lastGen the newest handed out, so a bridge that never
	// made it in cannot be mistaken for the one that did.
	procMu  sync.Mutex
	proc    *adapter.Process
	tree    procgroup.Group
	conn    *jsonrpc.Conn
	stdin   io.WriteCloser
	gen     uint64
	lastGen uint64
	closing bool
	// rewindMu keeps rewinds one at a time.
	rewindMu sync.Mutex
	cwd      string
	// configDir is resolved from the same per-instance environment the child
	// received, so origin enrichment cannot accidentally inspect another
	// Claude account's skills.
	configDir string
	// accountFile is the .claude.json the child reads its login from;
	// account caches the id in it (see accountID).
	accountFile string
	account     string
	// taskRoot is where the child writes task output files, resolved the
	// same way; "" disables the live tail of foreground Bash (output.go).
	// tailEvery and tailPatience override its poll interval and how long it
	// looks for a file; zero means the defaults.
	taskRoot     string
	tailEvery    time.Duration
	tailPatience time.Duration
	// commands is the adapter's, shared by every session.
	commands *commandCache

	harnessSessionID string

	events chan proto.Emission
	done   chan struct{}
	closed sync.Once
	// The bridge read loop closes events when stdout ends. Cancel can emit a
	// synthetic finish immediately after its interrupt RPC returns, at the same
	// moment the bridge exits, so send and close share this lock.
	eventsMu     sync.Mutex
	eventsClosed bool

	mu        sync.Mutex
	turnID    string
	streams   map[string]*stream
	sawResult bool

	// suggestFor is the turn a prompt_suggestion would belong to: the last
	// one, set by a result that ended it normally. The suggestion arrives
	// after that result, when turnID is already clear, and carries no turn
	// of its own. Any other result, a new turn, or the suggestion itself
	// clears it, so a late one is dropped rather than put on the wrong turn.
	suggestFor string

	// ref is the open turn's HarnessRef: the uuid of the first entry it put
	// in Claude's transcript, which is what a rewind cuts before. A prompted
	// turn's is its prompt, echoed under the uuid the sidecar stamped on it;
	// refAny is set for a turn the harness opened by itself, whose first
	// top-level message is its first entry.
	ref    string
	refAny bool
	// steers are prompts handed to the harness mid-turn that it has not read
	// yet, keyed by the uuid stamped on them; the value is whether Cancel
	// has since discarded them. The harness echoes the uuid back when it
	// reads a message, which is how each one is matched (handleUser).
	steers map[string]bool
	// nextOrigin is who the next turn the harness opens by itself is for,
	// when the SDK said so on the message that woke it (replayOrigin): a
	// background task's notification, a scheduled task firing. Empty means
	// it did not say, and the turn is a plain wakeup.
	nextOrigin proto.Origin
	// suppress is set while the harness is running a steer that Cancel
	// discarded: the CLI runs whatever it was holding as a fresh turn the
	// moment an interrupt lands, so that turn is interrupted in its own
	// right and its output kept out of the log until its result arrives.
	suppress bool
	model    string
	effort   string
	// oneM records whether this process was started with the 1M window
	// enabled. It is start-time and immutable: the CLI reads
	// CLAUDE_CODE_DISABLE_1M_CONTEXT once at boot, so no model switch or
	// harness report changes it.
	oneM bool
	// jobs is what the adapter knows about each task the harness has
	// reported, keyed by task id: the linkage every job row must repeat, and
	// whether a terminal row has already gone out. toolJobs maps the spawning
	// tool_use id back to the job, which is how a subagent's own result — and
	// anything else the SDK labels with parent_tool_use_id — finds its job.
	jobs     map[string]*jobLink
	toolJobs map[string]string
	// monitorCalls holds the tool_use ids of Monitor calls whose task has
	// not started yet. The SDK reports a Monitor's task as local_bash, so
	// the spawning tool's name is the only thing that says it is a monitor.
	monitorCalls map[string]bool
	// background is the live set the harness last reported through
	// background_tasks_changed. It is a level signal with replace semantics:
	// an id that drops out without a terminal row of its own was reaped, and
	// the job is finished here so it cannot spin forever.
	background map[string]bool
	// compacting is set while the harness reports it is compacting, so the
	// null status that ends it clears the line and a null that only reports
	// a permission-mode change leaves a live retry alone.
	compacting bool
	// epochDetail says the session reports what each epoch started from
	// (compaction.go). startDetail is the first epoch's, still to be read at
	// the next result. compacted is a compaction's, still to be read at the
	// epoch's first answer or the next result, whichever comes first;
	// epochOpen says it was read at the answer and is read again at the
	// result. epochRead is closed when the last read has gone out.
	epochDetail bool
	startDetail bool
	compacted   bool
	epochOpen   bool
	epochRead   chan struct{}
	// todos holds the ids of the main agent's TodoWrite calls, which go out
	// as plan.updated rather than tool calls. The id is remembered from the
	// stream until the tool result arrives, so neither the start nor the
	// result grows a tool row for a call the transcript shows as a task list.
	todos map[string]bool
	// tails are the running foreground Bash calls being tailed, keyed by
	// tool_use id.
	tails map[string]*tail

	// fatal is the last thing the bridge said before it died. The SDK reports
	// a harness that refuses to start — an expired login above all — by
	// throwing, and that throw is the only description of what went wrong
	// anyone will ever get. Keeping it here is what lets the turn that dies
	// say why instead of "the process is gone".
	fatal string

	// limited is set when the turn's main thread was refused for a plan usage
	// limit, and read and cleared by the result that ends the turn.
	limited bool
	// rejected maps each limit window currently refusing the account to when
	// it reopens (epoch ms, 0 if the CLI did not say). Cleared with limited:
	// a limit turn's reset time is the latest of these, so the server knows
	// when continuing can succeed.
	rejected map[string]int64

	// usage carries both cost accounting and window occupancy; it is kept on
	// the session and re-emitted whole so a result (accounting + fallback
	// occupancy) and a context_usage message (authoritative occupancy) can
	// each update their part without clobbering the other's.
	usage proto.UsageUpdatedPayload
	// lastPromptTokens is the size of the most recent request's prompt — the
	// final assistant message's fresh + cached input — which is the occupancy
	// fallback when the harness cannot report context usage directly. It
	// deliberately excludes output: this request's output is next request's
	// input, so counting it would double-count.
	lastPromptTokens int64

	// scopedLimit is the model name the last usage read gave its model-scoped
	// weekly bucket. Streamed rate-limit events cannot name the model, so this
	// is what lets one land on the row the read drew rather than opening a
	// second one under a guessed name.
	scopedLimit string
}

func (s *session) Events() <-chan proto.Emission { return s.events }

func (s *session) Prompt(ctx context.Context, in adapter.PromptInput) error {
	// A bridge that has already died cannot be prompted, and pretending
	// otherwise is how a login failure turned into a mystery: the turn opened,
	// the write failed on a broken pipe (or the actor had already torn the
	// session down), and every screen downstream fell back to describing a
	// server restart. Refuse with the reason the bridge actually gave.
	select {
	case <-s.rpc().Done():
		reason, kind := s.exitReason()
		return &adapter.FailureError{Kind: kind, Err: errors.New(reason)}
	default:
	}

	s.mu.Lock()
	// The actor believed the session was idle when it accepted this prompt,
	// but the harness may have started work by itself in the meantime — the
	// turn it opened is queued on the event channel and the actor has not
	// seen it yet. Overwriting that turn's id here would label the harness's
	// in-flight work with this prompt's turn and leave the open turn
	// unfinished forever. Refuse instead; the caller can retry when idle.
	if s.turnID != "" && s.turnID != in.TurnID {
		s.mu.Unlock()
		return adapter.ErrResumed
	}
	if s.turnID == "" {
		s.ref, s.refAny = "", false
	}
	s.turnID = in.TurnID
	s.nextOrigin = ""
	s.sawResult = false
	s.suggestFor = ""
	s.mu.Unlock()

	return s.rpc().Notify("prompt", promptParams(in.Text, in.Images, in.TurnID))
}

// promptParams is the sidecar's prompt frame. Paths, not bytes: the sidecar
// reads the files and base64s them into image and document blocks, so a 10 MB
// PDF never crosses this pipe as JSON. The uuid rides on the message
// and comes back on the replay the CLI emits when it reads it.
func promptParams(text string, images []proto.PromptImage, uuid string) map[string]any {
	params := map[string]any{"text": text, "uuid": uuid}
	if len(images) > 0 {
		out := make([]map[string]any, 0, len(images))
		for _, img := range images {
			out = append(out, map[string]any{"path": img.Path, "mediaType": img.MediaType})
		}
		params["images"] = out
	}
	return params
}

// Steer hands the harness a prompt while a turn is running. The CLI holds it
// and folds it into the conversation at its next model call — after the tool
// it is running finishes — the way the interactive terminal does. The replay
// echo carrying the queue id is how handleUser learns it was read.
func (s *session) Steer(ctx context.Context, in adapter.PromptInput) error {
	select {
	case <-s.rpc().Done():
		reason, kind := s.exitReason()
		return &adapter.FailureError{Kind: kind, Err: errors.New(reason)}
	default:
	}
	if in.QueueID == "" {
		return errors.New("a steered prompt needs a queue id")
	}
	s.mu.Lock()
	s.steers[in.QueueID] = false
	s.mu.Unlock()
	if err := s.rpc().Notify("prompt", promptParams(in.Text, in.Images, in.QueueID)); err != nil {
		s.mu.Lock()
		delete(s.steers, in.QueueID)
		s.mu.Unlock()
		return err
	}
	return nil
}

func (s *session) Cancel(ctx context.Context) error {
	s.mu.Lock()
	turn := s.turnID
	// Stop means stop: a steer the harness has not read yet is discarded
	// here. The CLI will still try to run it as a fresh turn once the
	// interrupt lands; handleUser recognises the echo and interrupts that.
	for id := range s.steers {
		s.steers[id] = true
	}
	s.mu.Unlock()
	if turn == "" {
		return nil
	}

	// An interrupted streaming query does not reliably emit a result. Wait for
	// the bridge to confirm the SDK accepted the interrupt, then close the
	// canonical turn ourselves. If a result won the race it already cleared the
	// same id and emitted the finish, so the identity guard prevents a duplicate.
	if err := s.rpc().Call(ctx, "interrupt", map[string]any{}, nil); err != nil {
		return err
	}
	s.stopTails()
	s.mu.Lock()
	if s.turnID != turn {
		s.mu.Unlock()
		return nil
	}
	s.turnID = ""
	s.sawResult = true
	s.suggestFor = ""
	// What the interrupted turn still writes after this (the tool result it
	// was waiting on, the interruption notice) is not the next turn's start.
	ref := s.takeRef()
	s.mu.Unlock()
	s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: turn, StopReason: proto.StopCancelled, HarnessRef: ref,
	}))
	return nil
}

// SetMode switches the permission mode mid-session via the SDK's
// setPermissionMode, which needs no restart in streaming input mode. It is a
// request, not a notification, so a mode the harness refuses (managed settings
// can disable bypass and auto) comes back as a legible error.
func (s *session) SetMode(ctx context.Context, mode string) error {
	if err := s.rpc().Call(ctx, "setPermissionMode", map[string]any{"mode": mode}, nil); err != nil {
		return err
	}
	s.mu.Lock()
	s.launch.cfg.PermissionMode = mode
	s.mu.Unlock()
	return nil
}

// SetModel switches the model mid-session via the SDK's setModel. It is a
// request, not a notification, for the same reason as SetMode: a model the
// harness refuses — an id gone stale in the catalogue, or one a client made up
// — must come back as an error rather than be recorded as the running model
// while the session keeps using the old one. Local state is updated only once
// the harness has acknowledged the switch.
func (s *session) SetModel(ctx context.Context, model string) error {
	if err := s.rpc().Call(ctx, "setModel", map[string]any{"model": model}, nil); err != nil {
		return err
	}
	s.mu.Lock()
	s.model = s.tagged(model)
	s.launch.cfg.Model = model
	// The cached window was the old model's, as the harness reported it.
	// Clearing it stops a stale value persisting across the switch: the next
	// result falls back to the window this process was started with, and the
	// next context_usage report replaces it with the harness's authoritative
	// figure for the new model.
	s.usage.ContextWindow = 0
	s.usage.ContextLimit = 0
	s.mu.Unlock()
	return nil
}

// SetEffort switches reasoning effort mid-session via the SDK's
// applyFlagSettings, which changes effortLevel on a running streaming session
// with no restart. Like SetModel it is a request: an effort the harness
// refuses must surface as an error rather than be recorded as applied.
func (s *session) SetEffort(ctx context.Context, effort string) error {
	if err := s.rpc().Call(ctx, "setEffort", map[string]any{"effort": effort}, nil); err != nil {
		return err
	}
	s.mu.Lock()
	s.effort = effort
	s.launch.cfg.Effort = effort
	s.mu.Unlock()
	return nil
}

// StopJob asks the harness to stop one running task — a subagent or a
// background shell — through the SDK's stopTask. A request rather than a
// notification, like the other switches: an id the harness does not know must
// come back as an error. The harness reports the outcome itself as a
// task_notification, which is what finishes the job.
func (s *session) StopJob(ctx context.Context, jobID string) error {
	return s.rpc().Call(ctx, "stopTask", map[string]any{"taskId": jobID}, nil)
}

// Close tears down the bridge. Closing stdin is the primary signal: the
// sidecar watches for EOF and exits, taking Claude Code with it. The kill is
// a backstop for a wedged process.
func (s *session) Close() error {
	s.closed.Do(func() {
		// done first: it releases any emit stuck on a full channel, and with
		// it the tailers queued behind that emit, before Close waits on them.
		close(s.done)
		s.stopTails()
		s.procMu.Lock()
		s.closing = true
		b := s.current()
		s.procMu.Unlock()
		b.stop()
	})
	return nil
}

// current is the running bridge. procMu must be held.
func (s *session) current() *bridge {
	return &bridge{gen: s.gen, proc: s.proc, tree: s.tree, conn: s.conn, stdin: s.stdin}
}

// watchExit ends the session when its bridge does. A bridge a rewind has
// replaced ends without a word: the session carries on with the next one.
func (s *session) watchExit(conn *jsonrpc.Conn, gen uint64) {
	<-conn.Done()
	if !s.isCurrent(gen) {
		return
	}
	s.stopTails()

	s.mu.Lock()
	turn, saw := s.turnID, s.sawResult
	s.turnID = ""
	ref := s.takeRef()
	s.mu.Unlock()

	if turn != "" && !saw {
		reason, kind := s.exitReason()
		s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
			TurnID: turn, StopReason: proto.StopError, Error: reason, Failure: kind, HarnessRef: ref,
		}))
	}
	s.closeEvents()
}

// takeRef returns the open turn's HarnessRef and clears it for the next
// turn. mu must be held.
func (s *session) takeRef() string {
	ref := s.ref
	s.ref, s.refAny = "", false
	return ref
}

// exitReason explains a bridge that is no longer there, in the terms the
// person reading it can act on. The common case by far is an account that
// needs to log in again: Claude Code exits immediately, the SDK throws, and
// without this the only trace is a line in the server log.
func (s *session) exitReason() (message, failure string) {
	s.mu.Lock()
	fatal := s.fatal
	s.mu.Unlock()
	s.procMu.Lock()
	proc, conn := s.proc, s.conn
	s.procMu.Unlock()

	if msg, ok := loginRequired(fatal); ok {
		return msg, proto.FailureAuth
	}
	// Either end can be the one killed, Claude Code or the bridge around it.
	if strings.Contains(fatal, claudeKilled) && !proc.Killed() {
		return adapter.KilledOutsideReason("Claude Code"), ""
	}
	if fatal != "" && !proc.KilledOutside() {
		msg := "claude exited: " + briefly(fatal)
		if tail := proc.Tail(); tail != "" {
			msg += "\n" + tail
		}
		return msg, ""
	}
	return proc.ExitReason(conn.Err()), ""
}

// claudeKilled is how the Agent SDK reports that Claude Code was SIGKILLed.
const claudeKilled = "Claude Code process terminated by signal SIGKILL"

// authNeedles are what an unauthenticated Claude Code says on its way out. The
// wording moves between releases, so this matches the several shapes it has
// taken rather than one exact string.
var authNeedles = []string{
	"/login",
	"not logged in",
	"authentication_failed",
	"invalid api key",
	"authentication_error",
	"authentication failed",
	"oauth token has expired",
	"oauth token is invalid",
	"please run claude login",
	"unauthorized",
	"status 401",
	"http 401",
}

// loginRequired reports whether a bridge failure was an authentication
// failure, and returns the message to show if so. The message names the fix,
// because "log in" is something only the human at the keyboard can do.
func loginRequired(fatal string) (string, bool) {
	low := strings.ToLower(fatal)
	for _, needle := range authNeedles {
		if strings.Contains(low, needle) {
			return "claude needs you to sign in again: run `claude` in a terminal and use /login, " +
				"or give this provider instance a valid CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY", true
		}
	}
	return "", false
}

func (s *session) emit(e proto.Emission) {
	s.eventsMu.Lock()
	defer s.eventsMu.Unlock()
	if s.eventsClosed {
		return
	}
	select {
	case s.events <- e:
	case <-s.done:
	}
}

func (s *session) closeEvents() {
	s.eventsMu.Lock()
	defer s.eventsMu.Unlock()
	if s.eventsClosed {
		return
	}
	s.eventsClosed = true
	close(s.events)
}

// OpenTurn implements adapter.TurnReporter.
func (s *session) OpenTurn() string { return s.currentTurn() }

func (s *session) currentTurn() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.turnID
}

// ensureTurn returns the active turn id, opening a harness-initiated turn if
// none is open. The SDK can resume work without being prompted — a background
// task completing, an auto-continuation — and that work is a real turn: it
// needs an id so its events can be grouped, and a turn.started so projections
// know the session is no longer idle. A turn opened here has no prompt; that
// is what marks it as the harness's own doing. Nobody asked for it, so it is
// a wakeup unless the message that woke the harness said what it was.
func (s *session) ensureTurn() string {
	s.mu.Lock()
	if s.turnID != "" {
		id := s.turnID
		s.mu.Unlock()
		return id
	}
	id := uuid.NewString()
	s.turnID = id
	s.sawResult = false
	s.suggestFor = ""
	s.ref, s.refAny = "", true
	origin := s.nextOrigin
	s.nextOrigin = ""
	s.mu.Unlock()
	if origin == "" {
		origin = proto.OriginWakeup
	}

	s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: id, Origin: origin}))
	return id
}

// handleRequest services the bridge's only inbound request: a permission
// decision, which the host routes to a human and answers from any presenter.
func (s *session) handleRequest(ctx context.Context, method string, params json.RawMessage) (any, error) {
	if method != "permission" {
		return nil, fmt.Errorf("unsupported request: %s", method)
	}

	var p struct {
		ToolName  string          `json:"toolName"`
		ToolUseID string          `json:"toolUseId"`
		Input     json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}

	// AskUserQuestion is not a permission gate — it is a question for the human,
	// and the SDK only routes it through canUseTool because that is the one
	// callback a headless host exposes. Answering it with the generic allow/deny
	// prompt is wrong twice over: the human sees "Allow Once" instead of the
	// choices, and echoing the input back unchanged leaves the tool with no
	// answers, so it parks forever and the model hangs. The tool's own input
	// schema carries an `answers` field "collected by the permission component";
	// we raise a durable elicitation for the choices and feed the selections back
	// through it. See askUserQuestion.
	if p.ToolName == "AskUserQuestion" {
		return s.askUserQuestion(ctx, p.Input)
	}

	outcome, err := s.host.RequestPermission(ctx, adapter.PermissionRequest{
		TurnID:     s.currentTurn(),
		ToolCallID: p.ToolUseID,
		ToolName:   p.ToolName,
		Title:      toolTitle(p.ToolName, p.Input),
		RawInput:   p.Input,
		Options:    proto.DefaultPermissionOptions(),
	})
	if ctx.Err() != nil {
		// Withdrawn by the bridge (permissionCancelled) or the stream ended:
		// the response is never sent, so there is nothing to decide.
		return nil, ctx.Err()
	}
	if err != nil {
		return map[string]any{"behavior": "deny", "message": "permission unavailable: " + err.Error()}, nil
	}
	if outcome.Allowed() {
		return map[string]any{"behavior": "allow", "updatedInput": p.Input}, nil
	}
	return map[string]any{"behavior": "deny", "message": "Denied by user"}, nil
}

// askQuestion is one entry of an AskUserQuestion tool call.
type askQuestion struct {
	Question    string `json:"question"`
	Header      string `json:"header"`
	MultiSelect bool   `json:"multiSelect"`
	Options     []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
	} `json:"options"`
}

// askUserQuestion services an AskUserQuestion tool call as a durable elicitation:
// each question becomes an enum field the human answers from any attached device,
// and the chosen labels are returned as the tool's `answers` via updatedInput,
// which is how the SDK resolves the call. An empty answer set — the human
// declined, or the elicitation could not be raised — is the tool's own "user did
// not answer" path, so the model continues rather than hanging.
func (s *session) askUserQuestion(ctx context.Context, rawInput json.RawMessage) (any, error) {
	var parsed struct {
		Questions []askQuestion `json:"questions"`
	}
	if err := json.Unmarshal(rawInput, &parsed); err != nil {
		return nil, err
	}

	// Keep the original input object intact so updatedInput echoes every field
	// the tool expects; we add only `answers`.
	var input map[string]any
	if err := json.Unmarshal(rawInput, &input); err != nil {
		return nil, err
	}
	allow := func(answers map[string]string) (any, error) {
		input["answers"] = answers
		return map[string]any{"behavior": "allow", "updatedInput": input}, nil
	}

	// Questions map onto index keys (q0, q1, …) rather than their text so the
	// schema stays well-formed; the answers, though, are keyed by question text,
	// which is the shape the tool reads back and is guaranteed unique.
	properties := map[string]any{}
	required := make([]string, 0, len(parsed.Questions))
	keys := make([]string, len(parsed.Questions))
	for i, q := range parsed.Questions {
		key := fmt.Sprintf("q%d", i)
		keys[i] = key
		field := map[string]any{"type": "string", "title": q.Question}
		if q.Header != "" {
			field["description"] = q.Header
		}
		if len(q.Options) > 0 {
			values := make([]string, 0, len(q.Options))
			descriptions := map[string]string{}
			for _, o := range q.Options {
				values = append(values, o.Label)
				if o.Description != "" {
					descriptions[o.Label] = o.Description
				}
			}
			field["enum"] = values
			if len(descriptions) > 0 {
				// The presenter shows these beside each option; losing them can
				// leave a terse label ("Blue") without the trade-off it stood for.
				field["x-optionDescriptions"] = descriptions
			}
			// AskUserQuestion always offers a free-text answer alongside the
			// listed choices — the tool tells the model not to add its own
			// "Other" because the presenter supplies it. Carry that through.
			field["x-allowOther"] = true
		}
		if q.MultiSelect {
			// The human may pick more than one; the presenter returns an array,
			// which we join comma-separated per the tool's answer contract.
			field["x-multiSelect"] = true
		}
		properties[key] = field
		required = append(required, key)
	}

	schema, err := json.Marshal(map[string]any{
		"type": "object", "properties": properties, "required": required,
	})
	if err != nil {
		return allow(map[string]string{})
	}

	result, err := s.host.Elicit(ctx, adapter.ElicitationRequest{
		TurnID: s.currentTurn(),
		Prompt: "The assistant needs your input to continue.",
		Schema: schema,
	})
	if ctx.Err() != nil {
		return nil, ctx.Err() // withdrawn, as in handleRequest
	}
	if err != nil || result.Action != "accept" {
		return allow(map[string]string{})
	}

	var values map[string]any
	_ = json.Unmarshal(result.Value, &values)
	answers := map[string]string{}
	for i, q := range parsed.Questions {
		// A single-select answer arrives as a string; a multi-select one as an
		// array of labels, which the tool wants joined comma-separated.
		switch v := values[keys[i]].(type) {
		case string:
			if v != "" {
				answers[q.Question] = v
			}
		case []any:
			parts := make([]string, 0, len(v))
			for _, e := range v {
				if s, ok := e.(string); ok && s != "" {
					parts = append(parts, s)
				}
			}
			if len(parts) > 0 {
				answers[q.Question] = strings.Join(parts, ", ")
			}
		}
	}
	return allow(answers)
}

func (s *session) handleNotification(method string, params json.RawMessage) {
	switch method {
	case "message":
		var p struct {
			Message map[string]json.RawMessage `json:"message"`
		}
		if err := json.Unmarshal(params, &p); err != nil {
			return
		}
		s.handleSDKMessage(p.Message)

	case "rate_limits":
		// The bridge's post-turn usage read: a full snapshot the host's quota
		// cache merges after every completed turn. This is the account's
		// allowance, not session state, so it never becomes a canonical event.
		var p struct {
			Usage json.RawMessage `json:"usage"`
		}
		if err := json.Unmarshal(params, &p); err != nil || len(p.Usage) == 0 {
			return
		}
		snap, err := parseClaudeUsage(p.Usage)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.scopedLimit = scopedLimitName(p.Usage)
		s.mu.Unlock()
		s.reportQuota(snap)

	case "permissionCancelled":
		// The SDK aborted a permission request (or AskUserQuestion) it had
		// asked us, and the bridge has already settled it. Cancelling the
		// handler's ctx releases the host, which resolves the prompt as
		// cancelled; no answer goes back.
		var p struct {
			ID json.RawMessage `json:"id"`
		}
		if err := json.Unmarshal(params, &p); err != nil || len(p.ID) == 0 {
			return
		}
		s.rpc().CancelInbound(p.ID)

	case "fatal":
		var p struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(params, &p)
		// "session ended" is the bridge finishing normally, not a failure.
		if p.Message != "session ended" {
			s.host.Logf("claude bridge fatal: %s", p.Message)
			s.mu.Lock()
			s.fatal = p.Message
			s.mu.Unlock()
		}
	}
}

// handleSDKMessage maps one Agent SDK message onto canonical events. This is
// the only mapping in the system, and it is the reason the sidecar stays dumb.
func (s *session) handleSDKMessage(msg map[string]json.RawMessage) {
	s.trackSessionID(msg)
	// Output of a turn the CLI started from a discarded steer stays out of
	// the log; its result is what lifts the suppression (handleResult).
	s.mu.Lock()
	suppressed := s.suppress
	s.mu.Unlock()
	if suppressed {
		switch str(msg["type"]) {
		case "stream_event", "assistant":
			return
		case "system":
			// A retry or compaction inside the discarded turn is not the
			// status of any turn the user can see.
			switch str(msg["subtype"]) {
			case "api_retry", "status":
				return
			}
		}
	}
	defer s.noteEntry(msg)
	switch str(msg["type"]) {
	case "system":
		s.handleSystem(msg)
	case "stream_event":
		s.handleStreamEvent(msg)
	case "assistant":
		if str(msg["parent_tool_use_id"]) == "" {
			s.reportEpochs(false)
		}
		s.handleAssistant(msg)
	case "user":
		s.handleUser(msg)
	case "result":
		// A result carrying a parent_tool_use_id is a subagent finishing, not
		// the conversation. Letting it through would close the top-level turn
		// — and report "user's turn" — while the main agent is still working.
		if parent := str(msg["parent_tool_use_id"]); parent == "" {
			s.handleResult(msg)
		} else {
			s.handleSubagentResult(parent, msg)
		}
	case "context_usage":
		s.handleContextUsage(msg)
	case "prompt_suggestion":
		s.handleSuggestion(str(msg["suggestion"]))
	case "rate_limit_event":
		// The CLI streams this while a turn runs when a limit moves. It is a
		// sparse account-level update, not session state: it goes to the host's
		// quota cache, never into the transcript.
		s.mu.Lock()
		scoped := s.scopedLimit
		s.mu.Unlock()
		snap, ok := parseClaudeRateLimitEvent(msg["rate_limit_info"], scoped)
		if ok {
			s.reportQuota(snap)
		}
		// The quota snapshot drops events without utilization; a refusal
		// still says when its window reopens, so it is tracked on its own.
		var info rateLimitInfo
		if json.Unmarshal(msg["rate_limit_info"], &info) == nil {
			s.mu.Lock()
			switch {
			case info.blocked():
				s.reject(info)
			case info.Status == "allowed" || info.Status == "allowed_warning" || info.overage():
				delete(s.rejected, info.window())
			}
			s.mu.Unlock()
		}
	}
}

// trackSessionID follows the harness's own conversation id, which omniplex names at
// start but does not control afterwards: Claude Code rotates it in place when
// the user runs /clear, silently starting a new conversation under a new id in
// the same process. Every SDK message carries the id of the conversation it
// belongs to, so a rotation shows up on the first message after it. It is
// re-emitted as session.config_changed, which the projection folds into
// HarnessSessionID — the id the next resume passes back. Missing this is how a
// /clear'd session used to resurrect its cleared conversation after a server
// restart, answering from history the user had discarded and knowing nothing
// of the turns since the clear.
func (s *session) trackSessionID(msg map[string]json.RawMessage) {
	// Subagent traffic carries the parent Task's id, not the conversation's
	// identity; only top-level messages speak for the session.
	if str(msg["parent_tool_use_id"]) != "" {
		return
	}
	id := str(msg["session_id"])
	if id == "" {
		return
	}
	s.mu.Lock()
	// A rewound conversation reports its own id before it is written; it
	// keeps the id that says how to rebuild it until settleRewind.
	if conv := parseConversation(s.harnessSessionID); conv.pending() && conv.id == id {
		s.mu.Unlock()
		return
	}
	changed := id != s.harnessSessionID
	if changed {
		s.harnessSessionID = id
	}
	s.mu.Unlock()
	if changed {
		s.emit(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{
			HarnessSessionID: id,
		}))
	}
}

// tagged keeps the "[1m]" tag on the id this session reports as its model,
// because that id is what a resume starts the next process from: the harness
// reports the bare "claude-opus-5" once it is running, and recording that
// would silently drop the session back to 200k the next time it is resumed.
// The tag is truthful for as long as the process lives — the window was fixed
// at boot and no model switch moves it.
func (s *session) tagged(model string) string {
	if !s.oneM || model == "" || has1MTag(model) {
		return model
	}
	return model + tag1M
}

// contextWindowFor is the fallback window used only when the harness cannot
// report context usage directly (an older CLI without the control method).
// It reads the choice made at process start rather than the model's name: the
// window is whatever CLAUDE_CODE_DISABLE_1M_CONTEXT said when the CLI booted,
// which is 1M exactly when the starting model id carried the "[1m]" tag. A
// family name says nothing about it — a 1M-capable model started without the
// tag runs at 200k. When getContextUsage is available it supplies the real
// window and this is unused.
func contextWindowFor(oneM bool) int64 {
	if oneM {
		return 1_000_000
	}
	return 200_000
}

func (s *session) handleSystem(msg map[string]json.RawMessage) {
	switch str(msg["subtype"]) {
	case "commands_changed":
		if host, ok := s.host.(adapter.ComposerCatalogueInvalidator); ok {
			host.ComposerCatalogueChanged()
		}
	case "init":
		var init struct {
			Model          string `json:"model"`
			PermissionMode string `json:"permissionMode"`
		}
		remarshal(msg, &init)
		s.mu.Lock()
		s.model = s.tagged(init.Model)
		if init.PermissionMode != "" {
			s.launch.cfg.PermissionMode = init.PermissionMode
		}
		model := s.model
		harnessID := s.harnessSessionID
		s.mu.Unlock()
		s.emit(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{
			Model: model, Mode: init.PermissionMode, HarnessSessionID: harnessID,
		}))
	case "task_started", "task_progress", "task_updated", "task_notification", "background_tasks_changed":
		s.handleTask(msg)
		s.followTask(msg)
	case "api_retry":
		s.handleAPIRetry(msg)
	case "status":
		var st struct {
			Status         *string `json:"status"`
			PermissionMode string  `json:"permissionMode"`
		}
		remarshal(msg, &st)
		s.mu.Lock()
		// The harness moves its own mode too (leaving plan mode); a rewind
		// restarts in the one it is in.
		if st.PermissionMode != "" {
			s.launch.cfg.PermissionMode = st.PermissionMode
		}
		wasCompacting := s.compacting
		s.compacting = st.Status != nil && *st.Status == "compacting"
		s.mu.Unlock()
		switch {
		case st.Status == nil && wasCompacting:
			// The compaction is over, failed or not.
			s.emit(proto.Emit(proto.TurnStatus, proto.TurnStatusPayload{}))
		case st.Status != nil && *st.Status == "compacting":
			s.emit(proto.Emit(proto.TurnStatus, proto.TurnStatusPayload{State: proto.TurnCompacting}))
		}
		// "requesting" is a retried request going out too, so it must not
		// clear a retry: the line stays until the model answers.
	case "compact_boundary":
		var b struct {
			Meta struct {
				Trigger    string `json:"trigger"`
				PreTokens  int64  `json:"pre_tokens"`
				PostTokens int64  `json:"post_tokens"`
				DurationMs int64  `json:"duration_ms"`
			} `json:"compact_metadata"`
		}
		remarshal(msg, &b)
		// The boundary ends the compaction and clears the line itself.
		s.mu.Lock()
		s.compacting = false
		// A compaction's detail is filed on the latest compaction row, so
		// the last epoch's must be out before this one's row is made.
		read := s.epochRead
		s.compacted, s.epochOpen = s.epochDetail, false
		s.mu.Unlock()
		if read != nil {
			<-read
		}
		s.emit(proto.Emit(proto.ContextCompacted, proto.ContextCompactedPayload{
			Trigger:    b.Meta.Trigger,
			PreTokens:  b.Meta.PreTokens,
			PostTokens: b.Meta.PostTokens,
			DurationMs: b.Meta.DurationMs,
		}))
	}
}

// handleAPIRetry is the harness waiting out a failed model request before
// trying again. Without it a turn stuck behind an overloaded API looks hung.
func (s *session) handleAPIRetry(msg map[string]json.RawMessage) {
	var r struct {
		Attempt      int    `json:"attempt"`
		MaxRetries   int    `json:"max_retries"`
		RetryDelayMs int64  `json:"retry_delay_ms"`
		ErrorStatus  *int   `json:"error_status"`
		Error        string `json:"error"`
	}
	remarshal(msg, &r)
	var at int64
	if r.RetryDelayMs > 0 {
		at = time.Now().UnixMilli() + r.RetryDelayMs
	}
	s.emit(proto.Emit(proto.TurnStatus, proto.TurnStatusPayload{
		State:   proto.TurnRetrying,
		Attempt: r.Attempt,
		Max:     r.MaxRetries,
		Reason:  retryReason(r.Error, r.ErrorStatus),
		RetryAt: at,
	}))
}

// retryReason is the short cause shown beside a retry. The SDK's error class
// reads fine with its underscores dropped ("rate limit"); when it has no
// class to give, the HTTP status says more than "unknown", and no status at
// all means the request never got a response.
func retryReason(class string, status *int) string {
	if class != "" && class != "unknown" {
		return strings.ReplaceAll(class, "_", " ")
	}
	if status != nil {
		return fmt.Sprintf("HTTP %d", *status)
	}
	return "connection error"
}

// handleContextUsage folds the harness's own occupancy report — the structured
// twin of the /context command — into the usage payload. This is the correct
// source for "how full is the window": tokens in use now, measured against the
// window (the resolved auto-compaction window), with the category breakdown.
func (s *session) handleContextUsage(msg map[string]json.RawMessage) {
	var m struct {
		Usage struct {
			Model                string  `json:"model"`
			TotalTokens          int64   `json:"totalTokens"`
			MaxTokens            int64   `json:"maxTokens"`
			RawMaxTokens         int64   `json:"rawMaxTokens"`
			Percentage           float64 `json:"percentage"`
			IsAutoCompactEnabled bool    `json:"isAutoCompactEnabled"`
			AutoCompactThreshold int64   `json:"autoCompactThreshold"`
			Categories           []struct {
				Name       string `json:"name"`
				Tokens     int64  `json:"tokens"`
				IsDeferred bool   `json:"isDeferred"`
			} `json:"categories"`
		} `json:"usage"`
	}
	remarshal(msg, &m)
	u := m.Usage

	// The window occupancy is measured against. Prefer rawMaxTokens (the
	// auto-compaction window, which is what actually bounds the conversation);
	// fall back to maxTokens, then the model heuristic.
	window := u.RawMaxTokens
	if window == 0 {
		window = u.MaxTokens
	}
	if window == 0 {
		s.mu.Lock()
		window = contextWindowFor(s.oneM)
		s.mu.Unlock()
	}

	var cats []proto.ContextCategory
	for _, c := range u.Categories {
		// Deferred rows are out-of-window tool schemas, and the free/buffer
		// rows are the empty remainder — none of them occupy the window, so
		// they do not belong in a segmented bar of what is used.
		if c.IsDeferred || c.Tokens <= 0 || isFreeCategory(c.Name) {
			continue
		}
		cats = append(cats, proto.ContextCategory{Name: c.Name, Tokens: c.Tokens})
	}

	pct := u.Percentage
	if window > 0 {
		pct = float64(u.TotalTokens) / float64(window) * 100
	}

	s.mu.Lock()
	s.usage.ContextUsed = u.TotalTokens
	s.usage.ContextWindow = window
	s.usage.ContextLimit = u.MaxTokens
	s.usage.ContextPct = pct
	s.usage.ContextCategories = cats
	s.usage.AutoCompact = u.IsAutoCompactEnabled
	s.usage.AutoCompactThreshold = u.AutoCompactThreshold
	out := s.usage
	s.mu.Unlock()

	s.emit(proto.Emit(proto.UsageUpdated, out))
}

// isFreeCategory recognises the breakdown rows that are not occupied context —
// the empty remainder and the compaction reserve — by the labels the CLI uses.
func isFreeCategory(name string) bool {
	n := strings.ToLower(name)
	return strings.Contains(n, "free") || strings.Contains(n, "reserved") ||
		strings.Contains(n, "buffer") || strings.Contains(n, "available")
}

type streamEvent struct {
	Type    string `json:"type"`
	Index   int    `json:"index"`
	Message struct {
		ID string `json:"id"`
	} `json:"message"`
	ContentBlock struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"content_block"`
	Delta struct {
		Type     string `json:"type"`
		Text     string `json:"text"`
		Thinking string `json:"thinking"`
	} `json:"delta"`
}

func (s *session) handleStreamEvent(msg map[string]json.RawMessage) {
	var wrapper struct {
		Event streamEvent `json:"event"`
	}
	remarshal(msg, &wrapper)
	ev := wrapper.Event
	// Non-empty when this stream belongs to a subagent: the id of the Task
	// call that spawned it, carried on every SDK message the subagent emits.
	parent := str(msg["parent_tool_use_id"])

	switch ev.Type {
	case "message_start":
		s.mu.Lock()
		s.streams[parent] = &stream{messageID: ev.Message.ID, blocks: map[int]*block{}}
		s.mu.Unlock()

	case "content_block_start":
		// Output is starting. If no turn is open — the harness resumed work
		// by itself, without a prompt — this opens one, so the events below
		// never carry an empty turn id.
		turn := s.ensureTurn()
		s.mu.Lock()
		st := s.streams[parent]
		if st == nil {
			st = &stream{blocks: map[int]*block{}}
			s.streams[parent] = st
		}
		b := &block{kind: ev.ContentBlock.Type}
		todo := false
		switch ev.ContentBlock.Type {
		case "text", "thinking":
			b.blockID = fmt.Sprintf("%s:%d", st.messageID, ev.Index)
		case "tool_use":
			b.toolID, b.name = ev.ContentBlock.ID, ev.ContentBlock.Name
			s.noteToolName(b.toolID, b.name)
			todo = isPlanTool(b.name, parent)
			if todo {
				s.markTodo(b.toolID)
			}
		}
		st.blocks[ev.Index] = b
		s.mu.Unlock()

		if ev.ContentBlock.Type == "tool_use" && !todo {
			s.emit(proto.Emit(proto.ToolCallStarted, proto.ToolCallStartedPayload{
				TurnID:           turn,
				ToolCallID:       ev.ContentBlock.ID,
				Kind:             toolKind(ev.ContentBlock.Name),
				Title:            ev.ContentBlock.Name,
				Status:           proto.StatusPending,
				ParentToolCallID: parent,
			}))
		}

	case "content_block_delta":
		s.mu.Lock()
		var b *block
		if st := s.streams[parent]; st != nil {
			b = st.blocks[ev.Index]
		}
		s.mu.Unlock()
		if b == nil {
			return
		}
		turn := s.ensureTurn()
		switch ev.Delta.Type {
		case "text_delta":
			s.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
				TurnID: turn, Role: "agent", Kind: "text", BlockID: b.blockID, Delta: ev.Delta.Text,
				ParentToolCallID: parent,
			}))
		case "thinking_delta":
			s.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
				TurnID: turn, Role: "agent", Kind: "thought", BlockID: b.blockID, Delta: ev.Delta.Thinking,
				ParentToolCallID: parent,
			}))
		}
	}
}

func (s *session) handleAssistant(msg map[string]json.RawMessage) {
	var m struct {
		// Error is the SDK's classification of an API error the CLI turned
		// into a synthetic assistant message. "rate_limit" is a plan usage
		// limit: the message text says when it resets, and the turn's result
		// that follows does not say it was a limit at all.
		Error string `json:"error"`
		// APIErrorParams is undeclared by the SDK, but the CLI repeats the
		// refusing window on every blocked response, where rate_limit_event
		// is throttled to changes. Raw, so a malformed one cannot cost the
		// message its content.
		APIErrorParams struct {
			RateLimitInfo json.RawMessage `json:"rate_limit_info"`
		} `json:"api_error_params"`
		Message struct {
			ID      string `json:"id"`
			Content []struct {
				Type  string          `json:"type"`
				ID    string          `json:"id"`
				Name  string          `json:"name"`
				Text  string          `json:"text"`
				Input json.RawMessage `json:"input"`
			} `json:"content"`
			Usage struct {
				InputTokens              int64 `json:"input_tokens"`
				CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
				CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
			} `json:"usage"`
		} `json:"message"`
	}
	remarshal(msg, &m)

	if m.Error == "rate_limit" && str(msg["parent_tool_use_id"]) == "" {
		s.mu.Lock()
		s.limited = true
		var info rateLimitInfo
		if json.Unmarshal(m.APIErrorParams.RateLimitInfo, &info) == nil && info.blocked() {
			s.reject(info)
		}
		s.mu.Unlock()
	}

	// The prompt of the latest request is the conversation so far, so its
	// input (fresh + cached) is the context in use — the occupancy fallback
	// when the harness cannot report it directly. Output is excluded on
	// purpose: this request's output is the next request's input.
	if prompt := m.Message.Usage.InputTokens + m.Message.Usage.CacheReadInputTokens + m.Message.Usage.CacheCreationInputTokens; prompt > 0 {
		s.mu.Lock()
		s.lastPromptTokens = prompt
		s.mu.Unlock()
	}

	parent := str(msg["parent_tool_use_id"])
	// Text normally arrives as stream deltas and this whole message is a
	// recap. Not always: a built-in command answered by the harness itself —
	// /usage, /context, /cost — is a synthetic message with no stream events
	// at all, so its text exists nowhere but here. Anything not streamed is
	// emitted now, otherwise the command runs and the transcript shows nothing.
	s.mu.Lock()
	st := s.streams[parent]
	streamed := st != nil && st.messageID == m.Message.ID
	s.mu.Unlock()
	for i, c := range m.Message.Content {
		if c.Type == "text" && !streamed && c.Text != "" {
			s.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
				TurnID: s.ensureTurn(), Role: "agent", Kind: "text",
				BlockID: fmt.Sprintf("%s:%d", m.Message.ID, i), Delta: c.Text,
				ParentToolCallID: parent,
			}))
			continue
		}
		if c.Type != "tool_use" {
			continue
		}
		// A tool going active is a turn running. Resumed work does not always
		// lead with streaming text (the only other place a harness-initiated
		// turn is opened), so open one here too — otherwise the session reads
		// idle while the harness is invoking tools.
		turn := s.ensureTurn()
		s.mu.Lock()
		s.noteToolName(c.ID, c.Name)
		s.mu.Unlock()
		if isPlanTool(c.Name, parent) {
			if steps, ok := todoSteps(c.Input); ok {
				s.mu.Lock()
				s.markTodo(c.ID)
				s.mu.Unlock()
				// An empty list is the agent clearing its todos once the work
				// is done: there is nothing to show, as with an empty codex
				// plan. The call still goes nowhere — no tool row either.
				if len(steps) > 0 {
					s.emit(proto.Emit(proto.PlanUpdated, proto.PlanUpdatedPayload{
						TurnID: turn, ToolCallID: c.ID, Steps: steps,
					}))
				}
				continue
			}
			// Input that is not a todo list is shown as the plain tool call
			// it is, so nothing vanishes. The stream swallowed its start, so
			// that goes out first.
			if s.takeTodo(c.ID) {
				s.emit(proto.Emit(proto.ToolCallStarted, proto.ToolCallStartedPayload{
					TurnID: turn, ToolCallID: c.ID, Kind: toolKind(c.Name), Title: c.Name,
					Status: proto.StatusPending,
				}))
			}
		}
		s.emit(proto.Emit(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{
			ToolCallID:       c.ID,
			Status:           proto.StatusInProgress,
			Title:            toolTitle(c.Name, c.Input),
			RawInput:         c.Input,
			ParentToolCallID: parent,
		}))
	}
}

func (s *session) handleUser(msg map[string]json.RawMessage) {
	var m struct {
		Message struct {
			Content []struct {
				Type      string          `json:"type"`
				Text      string          `json:"text"`
				ToolUseID string          `json:"tool_use_id"`
				IsError   bool            `json:"is_error"`
				Content   json.RawMessage `json:"content"`
			} `json:"content"`
		} `json:"message"`
		IsReplay bool            `json:"isReplay"`
		UUID     string          `json:"uuid"`
		Origin   json.RawMessage `json:"origin"`
	}
	remarshal(msg, &m)

	if m.IsReplay {
		var text []string
		for _, c := range m.Message.Content {
			if c.Type == "text" {
				text = append(text, c.Text)
			}
		}
		s.handleReplay(m.UUID, strings.Join(text, "\n"), replayOrigin(m.Origin))
		return
	}

	// tool_use_result is the structured output of the tool, one per message:
	// it can only be matched to a block when the message carries just one.
	results := 0
	for _, c := range m.Message.Content {
		if c.Type == "tool_result" {
			results++
		}
	}

	for _, c := range m.Message.Content {
		if c.Type != "tool_result" {
			continue
		}
		if s.takeTodo(c.ToolUseID) {
			// The list already went out as plan.updated; a result here would
			// give the projection a tool row with nothing to show.
			continue
		}
		status := proto.StatusCompleted
		if c.IsError {
			status = proto.StatusFailed
		}
		var content []proto.ToolContent
		text, rest := s.toolResultContent(c.Content)
		if text != "" {
			content = append(content, proto.ToolContent{Type: "text", Text: text})
		}
		content = append(content, rest...)
		if results == 1 && !c.IsError {
			if diff, ok := fileChangeDiff(msg["tool_use_result"]); ok {
				content = append(content, diff)
			}
		}
		// Before the completion, so no live delta can trail it.
		s.stopTail(c.ToolUseID)
		s.emit(proto.Emit(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{
			ToolCallID: c.ToolUseID, Status: status, Content: content,
			ParentToolCallID: str(msg["parent_tool_use_id"]),
		}))
		s.linkBackgroundShell(c.ToolUseID, text)
	}
}

// handleReplay is the CLI reading a user message: with --replay-user-messages
// every one is echoed at the moment it enters the conversation, carrying the
// uuid the sidecar stamped on it. The echo of a turn's own prompt says
// nothing new. The echo of a steer is the event: read inside the running
// turn it is prompt.injected; read once the turn had already ended — the CLI
// starts a turn of its own with it — it is that turn's turn.started, naming
// the queue entry so the projection can fill in the images it carried.
//
// A message nobody here sent — one the CLI enqueued itself — read while idle
// wakes the harness; origin is what its SDK origin says it was, and the turn
// it opens takes it (ensureTurn).
func (s *session) handleReplay(id, text string, origin proto.Origin) {
	s.mu.Lock()
	cancelled, ok := s.steers[id]
	if !ok {
		// The turn's own prompt, entering the transcript under its id.
		if id != "" && id == s.turnID && s.ref == "" {
			s.ref, s.refAny = id, false
		}
		if s.turnID == "" && origin != "" {
			s.nextOrigin = origin
		}
		s.mu.Unlock()
		return
	}
	delete(s.steers, id)
	if cancelled {
		// Cancel discarded this one before it was read. The CLI is starting
		// a turn with it regardless; interrupt that too, once, and keep its
		// output out of the log until the result clears suppress.
		start := !s.suppress
		s.suppress = true
		s.mu.Unlock()
		if start {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				_ = s.rpc().Call(ctx, "interrupt", map[string]any{}, nil)
			}()
		}
		return
	}
	if turn := s.turnID; turn != "" {
		s.mu.Unlock()
		s.emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: id, TurnID: turn}))
		return
	}
	turn := uuid.NewString()
	s.turnID = turn
	s.nextOrigin = ""
	s.sawResult = false
	s.suggestFor = ""
	s.ref, s.refAny = id, false
	s.mu.Unlock()
	s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: turn, Prompt: text, QueueID: id}))
}

// replayOrigin is the Omniplex origin of a user message the CLI enqueued by
// itself, from the SDK's origin on its replay: a scheduled task firing, a
// background task's notification, or an auto-continuation. "" for anything
// else, or when the CLI says nothing, which is a plain wakeup.
func replayOrigin(raw json.RawMessage) proto.Origin {
	var o struct {
		Kind    string `json:"kind"`
		Subkind string `json:"subkind"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &o) != nil {
		return ""
	}
	switch o.Kind {
	case "task-notification":
		if o.Subkind == "scheduled-trigger" {
			return proto.OriginScheduled
		}
		return proto.OriginTask
	case "auto-continuation":
		return proto.OriginRecovery
	}
	return ""
}

func (s *session) handleResult(msg map[string]json.RawMessage) {
	var r struct {
		IsError    bool   `json:"is_error"`
		StopReason string `json:"stop_reason"`
		// Result is the harness's own last word on the turn. On a failure it
		// is the whole explanation — "Not logged in · Please run /login" is a
		// result, not a crash — and dropping it left the turn saying only that
		// something went wrong.
		Result string `json:"result"`
		// TerminalReason distinguishes a turn that failed talking to the API
		// from one that failed on its own terms.
		TerminalReason string `json:"terminal_reason"`
		// Errors is where the SDK's error-shaped results carry their
		// diagnostics: that variant has no result field at all, so a turn that
		// failed before it could start — an expired login among them — says so
		// only here.
		Errors       []string `json:"errors"`
		TotalCostUSD float64  `json:"total_cost_usd"`
		Usage        struct {
			InputTokens              int64 `json:"input_tokens"`
			OutputTokens             int64 `json:"output_tokens"`
			CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	remarshal(msg, &r)

	// The result's usage is the main conversation's spend this turn, summed
	// over its requests. It leaves out subagents, so it is not the account's
	// spend — the Usage page reads that from the transcripts. It is also
	// wrong for occupancy — summing prompts that each already contain the whole
	// conversation overcounts by roughly O(N²) in tool calls. Occupancy comes
	// from the harness's context_usage report (handleContextUsage); until that
	// arrives — or on a CLI too old to send it — we fall back to the size of
	// the final request's prompt, which is the actual context in use.
	s.mu.Lock()
	s.usage.Input = r.Usage.InputTokens
	s.usage.Output = r.Usage.OutputTokens
	s.usage.CacheRead = r.Usage.CacheReadInputTokens
	s.usage.CacheWrite = r.Usage.CacheCreationInputTokens
	s.usage.Cost = r.TotalCostUSD
	// Refresh the occupancy fallback every turn, not just until the first
	// context_usage report: that report is emitted right after this and
	// overrides these values, but if it ever fails to arrive (an older CLI, a
	// dropped control request) the meter must still track the latest turn
	// rather than freeze on a stale reading. Reuse the last window the harness
	// reported so occupancy does not swing back to the heuristic each turn.
	used := s.lastPromptTokens
	window := s.usage.ContextWindow
	if window == 0 {
		window = contextWindowFor(s.oneM)
	}
	s.usage.ContextUsed = used
	s.usage.ContextWindow = window
	if used > 0 && window > 0 {
		s.usage.ContextPct = float64(used) / float64(window) * 100
	} else {
		s.usage.ContextPct = 0
	}
	out := s.usage
	s.mu.Unlock()

	s.emit(proto.Emit(proto.UsageUpdated, out))

	stop := r.StopReason
	switch {
	case r.IsError:
		stop = proto.StopError
	case stop == "":
		stop = proto.StopEndTurn
	}

	// A failed turn must say why. This is the path a login failure actually
	// takes — the harness does not crash, it answers with an error result —
	// and an error with no message left the only recourse a "continue where
	// it left off" button, whose prompt announces a server restart that never
	// happened.
	s.mu.Lock()
	limited := s.limited
	var resetAt int64
	if limited {
		resetAt = latestReset(s.rejected)
	}
	s.limited = false
	s.rejected = nil
	s.mu.Unlock()

	var failure, failureKind string
	switch {
	case limited:
		// A limit is a failure however the result is flagged: the turn did
		// no work, and what fixes it is time or another account.
		stop = proto.StopError
		failure, _ = resultFailure(r.Result, strings.Join(r.Errors, "\n"), r.TerminalReason)
		failureKind = proto.FailureLimit
	case stop == proto.StopError:
		failure, failureKind = resultFailure(r.Result, strings.Join(r.Errors, "\n"), r.TerminalReason)
	}

	// Whatever is still being tailed belongs to the turn that just ended.
	s.stopTails()
	s.mu.Lock()
	turn := s.turnID
	s.sawResult = true
	s.turnID = ""
	// The turn the CLI ran from a discarded steer has ended with this.
	s.suppress = false
	ref := ""
	if turn != "" {
		ref = s.takeRef()
	}
	// Only a normal end is offered a next prompt. A result with no turn (a
	// suppressed one) clears it too: its suggestion is not the last turn's.
	s.suggestFor = ""
	if stop == proto.StopEndTurn {
		s.suggestFor = turn
	}
	s.mu.Unlock()

	// A rewound conversation exists once a turn has gone into it; from here
	// it resumes by its own id.
	s.settleRewind()
	s.reportEpochs(true)

	// A result for a turn that was never started — no prompt, and no output
	// that would have opened one — has nothing to finish. Emitting it anyway
	// would put an unmatched turn.finished in the log.
	if turn == "" {
		return
	}

	s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: turn, StopReason: stop, Error: failure, Failure: failureKind, ResetAt: resetAt,
		HarnessRef: ref,
	}))
}

// handleSuggestion maps the SDK's prompt_suggestion onto turn.suggested for
// the turn that just ended. It is dropped once another turn has started, or
// when the last turn did not end normally.
func (s *session) handleSuggestion(text string) {
	s.mu.Lock()
	turn := s.suggestFor
	if s.turnID != "" || s.suppress {
		turn = ""
	}
	s.suggestFor = ""
	s.mu.Unlock()
	if turn == "" {
		return
	}
	if p, ok := proto.Suggested(turn, text); ok {
		s.emit(proto.Emit(proto.TurnSuggested, p))
	}
}

// rateLimitInfo is the CLI's account of one limit window, as rate_limit_event
// and a blocked assistant response both carry it. Type and reset are untyped
// because the CLI does not promise them; anything unexpected reads as unknown.
type rateLimitInfo struct {
	Status         string `json:"status"`
	RateLimitType  any    `json:"rateLimitType"`
	ResetsAt       any    `json:"resetsAt"` // epoch seconds
	OverageStatus  string `json:"overageStatus"`
	IsUsingOverage bool   `json:"isUsingOverage"`
	OverageInUse   bool   `json:"overageInUse"`
}

// overage reports whether extra usage is carrying the account past the
// window, in which case a rejected window refuses nothing.
func (i rateLimitInfo) overage() bool {
	return i.OverageStatus == "allowed" || i.OverageStatus == "allowed_warning" ||
		i.IsUsingOverage || i.OverageInUse
}

func (i rateLimitInfo) blocked() bool { return i.Status == "rejected" && !i.overage() }

func (i rateLimitInfo) window() string {
	if t, ok := i.RateLimitType.(string); ok && t != "" {
		return t
	}
	return "unknown"
}

func (i rateLimitInfo) resetAt() int64 {
	if secs, ok := i.ResetsAt.(float64); ok && secs > 0 && secs < 8.64e12 {
		return int64(secs * 1000)
	}
	return 0
}

// reject records a window refusing the account. Callers hold s.mu.
func (s *session) reject(info rateLimitInfo) {
	if s.rejected == nil {
		s.rejected = map[string]int64{}
	}
	s.rejected[info.window()] = info.resetAt()
}

// latestReset is when every refusing window has reopened: the latest reset,
// or 0 if any window's reset is unknown — a guess there would continue into
// another refusal.
func latestReset(rejected map[string]int64) int64 {
	var latest int64
	for _, at := range rejected {
		if at == 0 {
			return 0
		}
		latest = max(latest, at)
	}
	return latest
}

// resultFailure turns the harness's last word on a failed turn into something
// worth showing. An authentication failure gets the instruction that fixes it;
// anything else is passed through as the harness phrased it.
func resultFailure(result, diagnostics, terminalReason string) (message, failure string) {
	for _, said := range []string{result, diagnostics} {
		if msg, ok := loginRequired(said); ok {
			return msg, proto.FailureAuth
		}
	}
	for _, said := range []string{result, diagnostics} {
		if text := briefly(said); text != "" {
			return text, ""
		}
	}
	if terminalReason != "" {
		return "the turn failed: " + terminalReason, ""
	}
	return "the turn failed and the harness did not say why", ""
}

// ---- jobs ----

// jobLink is what every job row repeats so a consumer can rebuild the job
// from any one of them, plus whether the job has already been finished here.
type jobLink struct {
	toolUseID string
	parentJob string
	// monitor is set when the task was started by a Monitor call: no later
	// row may call it a shell.
	monitor bool
	done    bool
}

// link returns the linkage for a task, creating it on first sight. Caller
// holds s.mu.
func (s *session) link(taskID string) *jobLink {
	s.ensureJobs()
	l := s.jobs[taskID]
	if l == nil {
		l = &jobLink{}
		s.jobs[taskID] = l
	}
	return l
}

// ensureJobs lazily creates the job maps. Caller holds s.mu.
func (s *session) ensureJobs() {
	if s.jobs == nil {
		s.jobs = map[string]*jobLink{}
		s.toolJobs = map[string]string{}
		s.background = map[string]bool{}
		s.monitorCalls = map[string]bool{}
	}
}

// noteToolName remembers a Monitor call until its task starts. Caller holds
// s.mu.
func (s *session) noteToolName(toolUseID, name string) {
	if name != "Monitor" || toolUseID == "" {
		return
	}
	s.ensureJobs()
	s.monitorCalls[toolUseID] = true
}

// jobRow builds a payload carrying the task's linkage bundle. Caller holds
// s.mu.
func (s *session) jobRow(taskID string) proto.JobPayload {
	l := s.link(taskID)
	return proto.JobPayload{JobID: taskID, ToolCallID: l.toolUseID, ParentJobID: l.parentJob}
}

// backgroundShellResult is what Bash returns when run_in_background is set.
// It is the only place the SDK says which output file a shell writes to
// while the shell is still running: task_notification carries the path too,
// but only once the shell is done, which is too late to tail it.
var backgroundShellResult = regexp.MustCompile(`background with ID: (\S+)\. Output is being written to: (\S+?)\.?(?:\s|$)`)

func (s *session) linkBackgroundShell(toolUseID, text string) {
	m := backgroundShellResult.FindStringSubmatch(text)
	if m == nil {
		return
	}
	s.mu.Lock()
	// Only a task the SDK itself announced may be linked: tool output is
	// harness-controlled text, and a forged line must not turn an arbitrary
	// path into something the output endpoint will read back.
	s.ensureJobs()
	l, known := s.jobs[m[1]]
	if !known || l.done {
		s.mu.Unlock()
		return
	}
	if l.toolUseID == "" {
		l.toolUseID = toolUseID
	}
	s.toolJobs[toolUseID] = m[1]
	row := s.jobRow(m[1])
	monitor := l.monitor
	s.mu.Unlock()
	if !monitor {
		row.Kind = proto.JobShell
	}
	row.OutputFile = m[2]
	s.emitJob(proto.JobUpdated, row)
}

// emitJob sends one job row. A finished row marks the job done so the
// background set cannot reap it a second time; a later terminal row (a
// task_notification after a killed task_updated) still goes out, because the
// projection merges and the notification is what carries the output file.
func (s *session) emitJob(typ string, p proto.JobPayload) {
	if typ == proto.JobFinished {
		s.mu.Lock()
		s.link(p.JobID).done = true
		delete(s.background, p.JobID)
		s.mu.Unlock()
	}
	s.emit(proto.Emit(typ, p))
}

// handleTask maps the SDK's task_* system messages onto job events. The SDK
// speaks in edges (started, progress, updated, notification) and one level
// signal (background_tasks_changed); every row emitted here carries the whole
// linkage so the projection never has to pair them.
func (s *session) handleTask(msg map[string]json.RawMessage) {
	var m struct {
		Subtype      string `json:"subtype"`
		TaskID       string `json:"task_id"`
		ToolUseID    string `json:"tool_use_id"`
		Description  string `json:"description"`
		SubagentType string `json:"subagent_type"`
		TaskType     string `json:"task_type"`
		WorkflowName string `json:"workflow_name"`
		SkipTranscr  bool   `json:"skip_transcript"`
		LastToolName string `json:"last_tool_name"`
		Summary      string `json:"summary"`
		Status       string `json:"status"`
		OutputFile   string `json:"output_file"`
		Usage        *struct {
			TotalTokens int64 `json:"total_tokens"`
			ToolUses    int64 `json:"tool_uses"`
			DurationMs  int64 `json:"duration_ms"`
		} `json:"usage"`
		Patch struct {
			Status       string `json:"status"`
			Description  string `json:"description"`
			Error        string `json:"error"`
			IsBackground *bool  `json:"is_backgrounded"`
		} `json:"patch"`
		Tasks []struct {
			TaskID      string `json:"task_id"`
			TaskType    string `json:"task_type"`
			Description string `json:"description"`
		} `json:"tasks"`
	}
	remarshal(msg, &m)

	usage := func() *proto.JobUsage {
		if m.Usage == nil {
			return nil
		}
		return &proto.JobUsage{TotalTokens: m.Usage.TotalTokens, ToolUses: m.Usage.ToolUses, DurationMs: m.Usage.DurationMs}
	}

	if m.Subtype == "background_tasks_changed" {
		s.handleBackgroundTasks(m.Tasks)
		return
	}
	if m.TaskID == "" {
		return
	}

	s.mu.Lock()
	l := s.link(m.TaskID)
	if m.ToolUseID != "" {
		l.toolUseID = m.ToolUseID
		s.toolJobs[m.ToolUseID] = m.TaskID
		if s.monitorCalls[m.ToolUseID] {
			delete(s.monitorCalls, m.ToolUseID)
			l.monitor = true
		}
	}
	// The SDK's task_* messages are not typed with parent_tool_use_id, but if
	// one ever carries it (as its assistant/user messages do), it names the
	// Task call this job runs inside — which is a job we know.
	if parent := str(msg["parent_tool_use_id"]); parent != "" && l.parentJob == "" {
		l.parentJob = s.toolJobs[parent]
	}
	row := s.jobRow(m.TaskID)
	monitor := l.monitor
	s.mu.Unlock()

	switch m.Subtype {
	case "task_started":
		row.Kind = proto.ClassifyJob(m.TaskType)
		if monitor {
			row.Kind = proto.JobMonitor
		}
		row.TaskType = m.TaskType
		row.Name = m.Description
		row.Role = m.SubagentType
		row.WorkflowName = m.WorkflowName
		row.Hidden = m.SkipTranscr
		row.Status = proto.JobRunning
		s.emitJob(proto.JobStarted, row)

	case "task_progress":
		// Description here is the SDK's running commentary ("Running …"),
		// not the task's name: it is activity, and must not overwrite the
		// name task_started gave.
		row.Role = m.SubagentType
		row.Activity = m.Summary
		if row.Activity == "" {
			row.Activity = m.Description
		}
		if row.Activity == "" {
			row.Activity = m.LastToolName
		}
		row.Usage = usage()
		s.emitJob(proto.JobUpdated, row)

	case "task_updated":
		row.Name = m.Patch.Description
		row.Error = m.Patch.Error
		row.Backgrounded = m.Patch.IsBackground
		switch m.Patch.Status {
		case "completed":
			row.Status = proto.JobCompleted
			s.emitJob(proto.JobFinished, row)
		case "failed":
			row.Status = proto.JobFailed
			s.emitJob(proto.JobFinished, row)
		case "killed":
			row.Status = proto.JobStopped
			s.emitJob(proto.JobFinished, row)
		case "paused":
			row.Status = proto.JobPaused
			s.emitJob(proto.JobUpdated, row)
		case "running", "pending":
			row.Status = proto.JobRunning
			s.emitJob(proto.JobUpdated, row)
		default:
			s.emitJob(proto.JobUpdated, row)
		}

	case "task_notification":
		switch m.Status {
		case "failed":
			row.Status = proto.JobFailed
		case "stopped":
			row.Status = proto.JobStopped
		default:
			row.Status = proto.JobCompleted
		}
		row.OutputFile = m.OutputFile
		row.Activity = m.Summary
		row.Usage = usage()
		row.Hidden = m.SkipTranscr
		// Sent even when the job already finished (a killed task_updated
		// precedes it): the projection merges, and this row is the one that
		// names the output file.
		s.emitJob(proto.JobFinished, row)
	}
}

// handleBackgroundTasks applies the harness's authoritative live set. A task
// that was in the set and is not any more, with no terminal row seen for it,
// was reaped by the harness — the turn ended, or the process shut it down —
// and is finished here as stopped.
func (s *session) handleBackgroundTasks(tasks []struct {
	TaskID      string `json:"task_id"`
	TaskType    string `json:"task_type"`
	Description string `json:"description"`
}) {
	s.mu.Lock()
	s.ensureJobs()
	next := map[string]bool{}
	for _, t := range tasks {
		next[t.TaskID] = true
	}
	var reaped []proto.JobPayload
	for id := range s.background {
		if !next[id] && !s.link(id).done {
			row := s.jobRow(id)
			row.Status = proto.JobStopped
			reaped = append(reaped, row)
		}
	}
	s.background = next
	// A task the level reports before its own start row has been seen: seed
	// it now so a start that never arrives still leaves a job to reap.
	var unseen []proto.JobPayload
	for _, t := range tasks {
		if _, known := s.jobs[t.TaskID]; !known {
			s.link(t.TaskID)
			row := s.jobRow(t.TaskID)
			row.Kind = proto.ClassifyJob(t.TaskType)
			row.TaskType = t.TaskType
			row.Name = t.Description
			row.Status = proto.JobRunning
			backgrounded := true
			row.Backgrounded = &backgrounded
			unseen = append(unseen, row)
		}
	}
	s.mu.Unlock()

	for _, row := range unseen {
		s.emitJob(proto.JobStarted, row)
	}
	for _, row := range reaped {
		s.emitJob(proto.JobFinished, row)
	}
}

// handleSubagentResult folds a subagent's own result — the SDK's result
// message with parent_tool_use_id set — into its job's usage. It never
// touches the session's usage: that is the conversation's accounting, and a
// subagent's spend is already inside the parent's total_cost_usd.
func (s *session) handleSubagentResult(parentToolUseID string, msg map[string]json.RawMessage) {
	var r struct {
		TotalCostUSD float64 `json:"total_cost_usd"`
		Usage        struct {
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
		} `json:"usage"`
	}
	remarshal(msg, &r)

	s.mu.Lock()
	s.ensureJobs()
	jobID := s.toolJobs[parentToolUseID]
	var row proto.JobPayload
	if jobID != "" {
		row = s.jobRow(jobID)
	}
	s.mu.Unlock()
	if jobID == "" {
		return
	}
	row.Usage = &proto.JobUsage{
		TotalTokens: r.Usage.InputTokens + r.Usage.OutputTokens,
		Cost:        r.TotalCostUSD,
	}
	s.emitJob(proto.JobUpdated, row)
}

// ---- helpers ----

func str(raw json.RawMessage) string {
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

func remarshal(msg map[string]json.RawMessage, out any) {
	b, err := json.Marshal(msg)
	if err != nil {
		return
	}
	_ = json.Unmarshal(b, out)
}

// isPlanTool reports whether a tool call is the main agent's task list. A
// subagent's TodoWrite stays a plain tool call: its list is scratch work
// inside the Task row, not the turn's plan.
func isPlanTool(name, parent string) bool {
	return name == "TodoWrite" && parent == ""
}

// markTodo records a TodoWrite call id. The caller holds s.mu.
func (s *session) markTodo(id string) {
	if s.todos == nil {
		s.todos = map[string]bool{}
	}
	s.todos[id] = true
}

// takeTodo forgets a TodoWrite call id, reporting whether it was one.
func (s *session) takeTodo(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	todo := s.todos[id]
	delete(s.todos, id)
	return todo
}

// todoSteps decodes TodoWrite's input into plan steps. ok is false when the
// input carries no todo list at all; an empty list is a cleared one.
func todoSteps(input json.RawMessage) ([]proto.PlanStep, bool) {
	var in struct {
		Todos *[]struct {
			Content string `json:"content"`
			Status  string `json:"status"`
		} `json:"todos"`
	}
	if err := json.Unmarshal(input, &in); err != nil || in.Todos == nil {
		return nil, false
	}
	steps := make([]proto.PlanStep, 0, len(*in.Todos))
	for _, t := range *in.Todos {
		status := proto.PlanPending
		switch t.Status {
		case "in_progress":
			status = proto.PlanRunning
		case "completed":
			status = proto.PlanCompleted
		}
		steps = append(steps, proto.PlanStep{Text: t.Content, Status: status})
	}
	return steps, true
}

func toolKind(name string) string {
	switch name {
	case "Read", "NotebookRead":
		return proto.KindRead
	case "Edit", "Write", "NotebookEdit", "MultiEdit":
		return proto.KindEdit
	case "Bash", "BashOutput", "KillShell", "TaskOutput", "TaskStop":
		return proto.KindExecute
	case "Grep", "Glob", "Search":
		return proto.KindSearch
	case "WebFetch", "WebSearch":
		return proto.KindFetch
	case "Task", "Agent":
		return proto.KindAgent
	default:
		return proto.KindOther
	}
}

func toolTitle(name string, input json.RawMessage) string {
	var in map[string]any
	if len(input) > 0 {
		_ = json.Unmarshal(input, &in)
	}
	pick := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := in[k].(string); ok && v != "" {
				return v
			}
		}
		return ""
	}
	switch name {
	case "Bash":
		if c := pick("command"); c != "" {
			return firstLine(c)
		}
	case "Read", "Write", "Edit", "NotebookEdit":
		if p := pick("file_path", "path", "notebook_path"); p != "" {
			return name + " " + short(p)
		}
	case "Grep", "Glob":
		if p := pick("pattern"); p != "" {
			return name + " " + p
		}
	case "WebFetch", "WebSearch":
		if u := pick("url", "query"); u != "" {
			return name + " " + u
		}
	case "Task", "Agent":
		if d := pick("description"); d != "" {
			return "Task: " + d
		}
	case "BashOutput", "TaskOutput":
		if id := pick("bash_id", "task_id", "shell_id"); id != "" {
			return name + " " + id
		}
	case "KillShell", "TaskStop":
		if id := pick("shell_id", "task_id", "bash_id"); id != "" {
			return name + " " + id
		}
	}
	return name
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i] + " …"
	}
	return s
}

// briefly reduces a thrown stack to something a one-line error can carry: the
// message, without the frames under it.
func briefly(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimSpace(s)
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return s
}

func short(p string) string {
	parts := strings.Split(p, "/")
	if len(parts) <= 3 {
		return p
	}
	return ".../" + strings.Join(parts[len(parts)-2:], "/")
}

// toolResultContent splits a tool_result's content into its text, joined as
// one string, and the rest: one piece per image block, in order. An image's
// bytes go to the host's store and never into the content — not even through
// the raw-JSON fallback, which only ever sees a scalar.
func (s *session) toolResultContent(raw json.RawMessage) (string, []proto.ToolContent) {
	if len(raw) == 0 {
		return "", nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return text, nil
	}
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		if raw[0] != '{' {
			return string(raw), nil
		}
		// A lone block where an array was expected.
		items = []json.RawMessage{raw}
	}
	var sb strings.Builder
	var rest []proto.ToolContent
	for _, item := range items {
		var b struct {
			Type   string `json:"type"`
			Text   string `json:"text"`
			Source struct {
				Type string `json:"type"`
				Data string `json:"data"`
			} `json:"source"`
		}
		if json.Unmarshal(item, &b) != nil {
			// A bare string among the blocks is text; anything else is not
			// shown.
			var str string
			if json.Unmarshal(item, &str) == nil {
				sb.WriteString(str)
			}
			continue
		}
		switch b.Type {
		case "text":
			sb.WriteString(b.Text)
		case "image":
			if b.Source.Type == "base64" {
				rest = append(rest, adapter.ToolImage(s.host, b.Source.Data))
			} else {
				rest = append(rest, adapter.ImageNotShown(cmp.Or(b.Source.Type, "no source")+" source"))
			}
		}
	}
	return sb.String(), rest
}

// fileChangeDiff renders an Edit or Write result's structured output as a
// unified patch. A new file has no hunks; its content becomes one all-added
// hunk.
func fileChangeDiff(raw json.RawMessage) (proto.ToolContent, bool) {
	if len(raw) == 0 {
		return proto.ToolContent{}, false
	}
	var out struct {
		Type            string `json:"type"`
		FilePath        string `json:"filePath"`
		Content         string `json:"content"`
		StructuredPatch []struct {
			OldStart int      `json:"oldStart"`
			OldLines int      `json:"oldLines"`
			NewStart int      `json:"newStart"`
			NewLines int      `json:"newLines"`
			Lines    []string `json:"lines"`
		} `json:"structuredPatch"`
	}
	if json.Unmarshal(raw, &out) != nil || out.FilePath == "" {
		return proto.ToolContent{}, false
	}
	rel := strings.TrimPrefix(out.FilePath, "/")
	var sb strings.Builder
	switch {
	case len(out.StructuredPatch) > 0:
		fmt.Fprintf(&sb, "--- a/%s\n+++ b/%s\n", rel, rel)
		for _, h := range out.StructuredPatch {
			fmt.Fprintf(&sb, "@@ -%d,%d +%d,%d @@\n", h.OldStart, h.OldLines, h.NewStart, h.NewLines)
			for _, l := range h.Lines {
				sb.WriteString(l)
				sb.WriteByte('\n')
			}
		}
	case out.Type == "create" && out.Content != "":
		lines := strings.Split(strings.TrimSuffix(out.Content, "\n"), "\n")
		fmt.Fprintf(&sb, "--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", rel, len(lines))
		for _, l := range lines {
			sb.WriteByte('+')
			sb.WriteString(l)
			sb.WriteByte('\n')
		}
	default:
		return proto.ToolContent{}, false
	}
	if sb.Len() > adapter.MaxToolDiff {
		return proto.ToolContent{}, false
	}
	return proto.ToolContent{Type: "diff", Path: out.FilePath, Text: sb.String()}, true
}
