package artefact

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// tree writes files under root, creating folders as needed.
func tree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		p := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDescribeFile(t *testing.T) {
	dir := t.TempDir()
	tree(t, dir, map[string]string{"Report (final).md": "# hi"})
	info, err := Describe(filepath.Join(dir, "Report (final).md"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Dir || info.Entry != "Report (final).md" || info.Files != 1 || info.Size != 4 || !strings.HasPrefix(info.MediaType, "text/markdown") || info.ModifiedAt == 0 {
		t.Fatalf("info = %+v", info)
	}
}

func TestDescribeFolderLeavesOutHiddenFilesDependenciesAndLinks(t *testing.T) {
	dir := t.TempDir()
	tree(t, dir, map[string]string{
		"proto/index.html":              "<h1>",
		"proto/assets/app.js":           "x",
		"proto/.env":                    "SECRET=1",
		"proto/.git/config":             "c",
		"proto/node_modules/x/index.js": "y",
	})
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "proto", "passwd")); err != nil {
		t.Fatal(err)
	}
	info, err := Describe(filepath.Join(dir, "proto"))
	if err != nil {
		t.Fatal(err)
	}
	if !info.Dir || info.Entry != "index.html" || info.Files != 2 || info.Size != 5 || !strings.HasPrefix(info.MediaType, "text/html") {
		t.Fatalf("info = %+v", info)
	}
}

func TestDescribeRefusesEmptyAndMissing(t *testing.T) {
	dir := t.TempDir()
	tree(t, dir, map[string]string{"empty.txt": "", "only-hidden/.env": "x"})
	for name, want := range map[string]error{"empty.txt": ErrEmpty, "only-hidden": ErrEmpty, "missing": ErrNotFound} {
		if _, err := Describe(filepath.Join(dir, name)); !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", name, err, want)
		}
	}
}

func TestResolveServesOnlyWhatIsInsideTheArtefact(t *testing.T) {
	dir := t.TempDir()
	tree(t, dir, map[string]string{
		"proto/index.html": "<h1>",
		"proto/.env":       "SECRET=1",
		"secret.txt":       "s",
		"report.md":        "r",
	})
	proto := filepath.Join(dir, "proto")
	os.Symlink(filepath.Join(dir, "secret.txt"), filepath.Join(proto, "escape.txt"))
	os.Symlink(filepath.Join(proto, "index.html"), filepath.Join(proto, "alias.html"))

	if p, err := Resolve(proto, true, "index.html"); err != nil || filepath.Base(p) != "index.html" {
		t.Fatalf("index: %q %v", p, err)
	}
	os.Symlink(".env", filepath.Join(proto, "env.txt"))
	// A symlink is never part of a folder, even one that stays inside it: a
	// share skips them, so the viewer must too.
	for _, rel := range []string{"../secret.txt", "escape.txt", "alias.html", "env.txt", ".env", "", "/index.html", "missing.html"} {
		if _, err := Resolve(proto, true, rel); err == nil {
			t.Errorf("%q resolved", rel)
		}
	}
	// A single file serves itself and nothing beside it.
	report := filepath.Join(dir, "report.md")
	if _, err := Resolve(report, false, "report.md"); err != nil {
		t.Fatalf("file: %v", err)
	}
	if _, err := Resolve(report, false, "secret.txt"); err == nil {
		t.Fatal("a file artefact served its neighbour")
	}
}

func TestSnapshotIsACopyThatUpdatesBehindTheSameLink(t *testing.T) {
	s := New(t.TempDir())
	src := filepath.Join(t.TempDir(), "proto")
	tree(t, src, map[string]string{"index.html": "one", "old.css": "o", ".env": "SECRET=1"})
	now := time.UnixMilli(1_000_000)

	first, err := s.Snapshot("s", "a", src, now)
	if err != nil {
		t.Fatal(err)
	}
	if first.Entry != "index.html" || first.ExpiresAt != now.Add(ShareTTL).UnixMilli() {
		t.Fatalf("share = %+v", first)
	}
	// Editing the source after sharing does not reach the link.
	tree(t, src, map[string]string{"index.html": "two"})
	os.Remove(filepath.Join(src, "old.css"))
	if b := readShared(t, s, "index.html"); b != "one" {
		t.Fatalf("shared copy followed the edit: %q", b)
	}
	if _, err := s.OpenShared("s", "a", ".env"); err == nil {
		t.Fatal("hidden file was shared")
	}

	later := now.Add(time.Hour)
	second, err := s.Snapshot("s", "a", src, later)
	if err != nil {
		t.Fatal(err)
	}
	if second.Nonce != first.Nonce || second.ExpiresAt != later.Add(ShareTTL).UnixMilli() {
		t.Fatalf("update changed the link or kept the old expiry: %+v then %+v", first, second)
	}
	if b := readShared(t, s, "index.html"); b != "two" {
		t.Fatalf("update not copied: %q", b)
	}
	if _, err := s.OpenShared("s", "a", "old.css"); err == nil {
		t.Fatal("a file deleted before the update is still shared")
	}

	// Stopping forgets the link: sharing again makes a new one.
	if err := s.Unshare("s", "a"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Share("s", "a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("share after stop: %v", err)
	}
	third, _ := s.Snapshot("s", "a", src, later)
	if third.Nonce == first.Nonce {
		t.Fatal("sharing again revived the stopped link")
	}
}

func readShared(t *testing.T, s *Store, rel string) string {
	t.Helper()
	p, err := s.OpenShared("s", "a", rel)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	return string(b)
}

func TestPublicSurvivesUpdatesButNotAStoppedShare(t *testing.T) {
	s := New(t.TempDir())
	src := filepath.Join(t.TempDir(), "proto")
	tree(t, src, map[string]string{"index.html": "one", "img/a.png": "png!"})
	now := time.UnixMilli(1_000_000)
	first, err := s.Snapshot("s", "a", src, now)
	if err != nil {
		t.Fatal(err)
	}
	pub := &Public{ID: "id", Rev: 1, URL: "https://h/id/"}
	if _, err := s.SetPublic("s", "a", first.Nonce, pub); err != nil {
		t.Fatal(err)
	}
	second, err := s.Snapshot("s", "a", src, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if second.Public == nil || *second.Public != *pub {
		t.Fatalf("update dropped the public copy: %+v", second.Public)
	}

	files, err := s.SharedFiles("s", "a")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0].Path != "img/a.png" || files[0].Size != 4 || files[1].Path != "index.html" {
		t.Fatalf("files = %+v", files)
	}
	if b, _ := os.ReadFile(files[0].Abs); string(b) != "png!" {
		t.Fatalf("abs path read %q", b)
	}

	// A publish that finishes after the share was stopped and made again
	// must not mark the new share public.
	s.Unshare("s", "a")
	third, _ := s.Snapshot("s", "a", src, now)
	if third.Public != nil {
		t.Fatalf("a new share inherited a stopped one's public copy: %+v", third.Public)
	}
	if _, err := s.SetPublic("s", "a", first.Nonce, pub); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale publish recorded: %v", err)
	}
	if sh, _ := s.Share("s", "a"); sh.Public != nil {
		t.Fatalf("share = %+v", sh)
	}
	if _, err := s.SharedFiles("s", "b"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("files of no share: %v", err)
	}
}

func TestPurgeThreadRemovesPublicCopiesBestEffort(t *testing.T) {
	s := New(t.TempDir())
	src := filepath.Join(t.TempDir(), "r.md")
	os.WriteFile(src, []byte("x"), 0o644)
	for _, id := range []string{"a", "b", "c"} {
		sh, err := s.Snapshot("s", id, src, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if id != "b" {
			s.SetPublic("s", id, sh.Nonce, &Public{ID: "pub-" + id, Rev: 1})
		}
	}
	var removed []string
	s.SetPublicRemover(func(ctx context.Context, p Public) error {
		if _, ok := ctx.Deadline(); !ok {
			t.Error("remove has no deadline")
		}
		removed = append(removed, p.ID)
		return errors.New("host down")
	})
	if err := s.PurgeThread("s"); err != nil {
		t.Fatalf("a failed remote delete stopped the purge: %v", err)
	}
	if strings.Join(removed, ",") != "pub-a,pub-c" {
		t.Fatalf("removed %v", removed)
	}
	if _, err := s.Share("s", "a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("local share survived the purge: %v", err)
	}
}

func TestForgetPublicKeepsEveryShareButItsPublicRecord(t *testing.T) {
	s := New(t.TempDir())
	src := filepath.Join(t.TempDir(), "r.md")
	os.WriteFile(src, []byte("x"), 0o644)
	for _, thread := range []string{"s", "t"} {
		sh, err := s.Snapshot(thread, "a", src, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		s.SetPublic(thread, "a", sh.Nonce, &Public{ID: "pub-" + thread, Rev: 1})
	}
	if _, err := s.Snapshot("s", "b", src, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := s.ForgetPublic(); err != nil {
		t.Fatal(err)
	}
	for _, k := range [][2]string{{"s", "a"}, {"t", "a"}, {"s", "b"}} {
		sh, err := s.Share(k[0], k[1])
		if err != nil || sh.Public != nil {
			t.Fatalf("%v: %+v %v", k, sh, err)
		}
	}
}

func TestShareRefusesBadIDs(t *testing.T) {
	s := New(t.TempDir())
	if _, err := s.Snapshot("../s", "a", t.TempDir(), time.Now()); !errors.Is(err, ErrBadPath) {
		t.Fatalf("bad thread id: %v", err)
	}
	if err := s.PurgeThread(".."); !errors.Is(err, ErrBadPath) {
		t.Fatalf("purge ..: %v", err)
	}
}

func TestSaveUploadNumbersTakenNamesAndNeverHidesAFile(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "uploads")
	a, err := SaveUpload(dir, "../../brief.pdf", strings.NewReader("a"))
	if err != nil || a != filepath.Join(dir, "brief.pdf") {
		t.Fatalf("first: %q %v", a, err)
	}
	b, _ := SaveUpload(dir, "brief.pdf", strings.NewReader("b"))
	if b != filepath.Join(dir, "brief (2).pdf") {
		t.Fatalf("second: %q", b)
	}
	if got, _ := os.ReadFile(a); string(got) != "a" {
		t.Fatalf("first overwritten: %q", got)
	}
	c, _ := SaveUpload(dir, ".bashrc", strings.NewReader("c"))
	if filepath.Base(c) != "bashrc" {
		t.Fatalf("hidden upload: %q", c)
	}
	if _, err := SaveUpload(dir, "empty.txt", strings.NewReader("")); !errors.Is(err, ErrEmpty) {
		t.Fatalf("empty: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "empty.txt")); err == nil {
		t.Fatal("empty upload left a file")
	}
}

func TestPickEntry(t *testing.T) {
	cases := []struct {
		files []string
		want  string
	}{
		{[]string{"only.bin"}, "only.bin"},
		{[]string{"a/index.html", "index.html"}, "index.html"},
		{[]string{"b.css", "page.html"}, "page.html"},
		{[]string{"docs/x.md", "README.md", "z.txt"}, "README.md"},
		{[]string{"b.bin", "c.bin"}, "b.bin"},
	}
	for _, c := range cases {
		if got := pickEntry(c.files); got != c.want {
			t.Errorf("pickEntry(%v) = %q, want %q", c.files, got, c.want)
		}
	}
}

func TestTokensRoundTripAndRefuseTampering(t *testing.T) {
	now := time.UnixMilli(1_000_000)
	s := NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	tok := s.Mint(Claims{Kind: KindShare, Thread: "s", Artefact: "a", Nonce: "n1", ExpiresAt: 2_000_000})
	c, err := s.Check(tok, KindShare, now)
	if err != nil || c.Thread != "s" || c.Artefact != "a" || c.Nonce != "n1" {
		t.Fatalf("claims = %+v, %v", c, err)
	}
	if _, err := s.Check(tok, KindPreview, now); err == nil {
		t.Fatal("share token accepted as preview")
	}
	if _, err := s.Check(tok, KindShare, time.UnixMilli(2_000_001)); err == nil {
		t.Fatal("expired token accepted")
	}
	other := NewSigner([]byte("fedcba9876543210fedcba9876543210"))
	if _, err := other.Check(tok, KindShare, now); err == nil {
		t.Fatal("token accepted under another key")
	}
	forged := s.Mint(Claims{Kind: KindShare, Thread: "t", Artefact: "a", ExpiresAt: 2_000_000})
	enc, _, _ := strings.Cut(forged, ".")
	_, sig, _ := strings.Cut(tok, ".")
	if _, err := s.Check(enc+"."+sig, KindShare, now); err == nil {
		t.Fatal("payload swap accepted")
	}
	never := s.Mint(Claims{Kind: KindAgent, Thread: "s"})
	if _, err := s.Check(never, KindAgent, time.UnixMilli(1<<50)); err != nil {
		t.Fatalf("non-expiring token: %v", err)
	}
}

func TestLoadSignerPersistsKey(t *testing.T) {
	dir := t.TempDir()
	a, err := LoadSigner(dir)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := LoadSigner(dir)
	tok := a.Mint(Claims{Kind: KindAgent, Thread: "s"})
	if _, err := b.Check(tok, KindAgent, time.Now()); err != nil {
		t.Fatalf("reloaded key rejected token: %v", err)
	}
}

func TestLoadSignerReplacesAShortKey(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".key"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	forged := NewSigner(nil).Mint(Claims{Kind: KindAgent, Thread: "s"})
	s, err := LoadSigner(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Check(forged, KindAgent, time.Now()); err == nil {
		t.Fatal("a token signed with an empty key was accepted")
	}
	again, _ := LoadSigner(dir)
	if _, err := again.Check(s.Mint(Claims{Kind: KindAgent, Thread: "s"}), KindAgent, time.Now()); err != nil {
		t.Fatalf("the replacement key did not persist: %v", err)
	}
}
