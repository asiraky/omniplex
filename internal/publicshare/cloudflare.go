package publicshare

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"strings"
)

// Cloudflare sets a host up on a Cloudflare account with a token the user
// pasted, and tears it down again. The token is used for the call and
// forgotten; only the Config is kept.
type Cloudflare struct {
	// API is the Cloudflare API base; empty is
	// https://api.cloudflare.com/client/v4. Tests point it at a fake.
	API  string
	HTTP *http.Client
}

// TokenURL opens Cloudflare's create-token page with the permissions setup
// needs already ticked, as an account-owned token: the dashboard asks the
// user which account it is for. permissionGroupKeys is, decoded:
//
//	[{"key":"workers_scripts","type":"edit"},
//	 {"key":"workers_r2","type":"edit"},
//	 {"key":"account_settings","type":"read"},
//	 {"key":"zone","type":"read"},
//	 {"key":"workers_routes","type":"edit"},
//	 {"key":"dns","type":"edit"}]
//
// The last three are only needed to serve on a custom domain.
const TokenURL = "https://dash.cloudflare.com/?to=/:account/api-tokens" +
	"&permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C" +
	"%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C" +
	"%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C" +
	"%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C" +
	"%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C" +
	"%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%5D" +
	"&name=Omniplex%20public%20sharing"

const (
	cloudflareAPI = "https://api.cloudflare.com/client/v4"
	workerScript  = "omniplex-share"
	shareBucket   = "omniplex-shares"
	// workerCompatibilityDate must match compatibility_date in
	// worker/wrangler.jsonc, so the Worker runs here as it does under
	// wrangler dev.
	workerCompatibilityDate = "2025-09-01"
)

// Nothing lives past 7 days from its last upload, so anything 31 days old
// is something a delete missed. The bucket's lifecycle rule removes it.
const (
	expireAfterSeconds         = 31 * 24 * 60 * 60
	abortMultipartAfterSeconds = 7 * 24 * 60 * 60
)

// Cloudflare error codes Connect and Disconnect act on.
const (
	cfBucketExists      = 10004
	cfBucketExistsOwned = 10073
	cfBucketNotFound    = 10006
	cfBucketNotEmpty    = 10008
	cfR2NotEnabled      = 10042
	// 10007 is "not found" for scripts, the workers.dev subdomain and
	// object keys alike.
	cfNotFound = 10007
)

// Connect creates the bucket, uploads the Worker with a fresh secret, and
// serves it on its workers.dev URL, or on domain when one is given (a
// hostname on a zone in the same account). Running it again on an account
// that already has the host replaces the Worker and its secret.
func (cf Cloudflare) Connect(ctx context.Context, token, domain string) (Config, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return Config{}, errors.New("paste a Cloudflare API token")
	}
	if domain != "" {
		d, ok := normaliseDomain(domain)
		if !ok {
			return Config{}, fmt.Errorf("%q is not a domain name", domain)
		}
		domain = d
	}
	api := cf.api(token)

	account, err := api.account(ctx)
	if err != nil {
		return Config{}, err
	}
	base := "/accounts/" + url.PathEscape(account)

	err = api.do(ctx, http.MethodPost, base+"/r2/buckets", jsonReq(map[string]string{"name": shareBucket}), nil)
	var ae *apiError
	switch {
	case err == nil:
	case errors.As(err, &ae) && (ae.has(cfBucketExists) || ae.has(cfBucketExistsOwned) || ae.Status == http.StatusConflict):
		// Connecting again: the bucket and the shares in it stay.
	case errors.As(err, &ae) && (ae.has(cfR2NotEnabled) || ae.mentions("notentitled") || ae.mentions("not entitled")):
		return Config{}, errors.New("R2 isn't enabled on this Cloudflare account yet: open R2 in the Cloudflare dashboard once to turn it on (the free plan is fine), then connect again")
	default:
		return Config{}, fmt.Errorf("creating the R2 bucket: %w", err)
	}

	lifecycle := map[string]any{"rules": []any{map[string]any{
		"id":         "expire-31d",
		"enabled":    true,
		"conditions": map[string]string{"prefix": ""},
		"deleteObjectsTransition": map[string]any{
			"condition": map[string]any{"type": "Age", "maxAge": expireAfterSeconds},
		},
		"abortMultipartUploadsTransition": map[string]any{
			"condition": map[string]any{"type": "Age", "maxAge": abortMultipartAfterSeconds},
		},
	}}}
	if err := api.do(ctx, http.MethodPut, base+"/r2/buckets/"+shareBucket+"/lifecycle", jsonReq(lifecycle), nil); err != nil {
		return Config{}, fmt.Errorf("setting the bucket to delete old files: %w", err)
	}

	secret := newSecret()
	body, err := workerUpload(secret)
	if err != nil {
		return Config{}, err
	}
	if err := api.do(ctx, http.MethodPut, base+"/workers/scripts/"+workerScript, body, nil); err != nil {
		return Config{}, fmt.Errorf("uploading the Worker: %w", err)
	}

	cfg := Config{
		Provider:  "cloudflare",
		Secret:    secret,
		AccountID: account,
		Script:    workerScript,
		Bucket:    shareBucket,
		Domain:    domain,
	}
	if domain != "" {
		attach := map[string]any{"hostname": domain, "service": workerScript, "enabled": true}
		if err := api.do(ctx, http.MethodPut, base+"/workers/domains", jsonReq(attach), nil); err != nil {
			return Config{}, fmt.Errorf("serving on %s (it must be a domain whose zone is on the same Cloudflare account): %w", domain, err)
		}
		cfg.URL = "https://" + domain
		return cfg, nil
	}

	var sub struct {
		Subdomain string `json:"subdomain"`
	}
	err = api.do(ctx, http.MethodGet, base+"/workers/subdomain", nil, &sub)
	if errors.As(err, &ae) && ae.has(cfNotFound) || err == nil && sub.Subdomain == "" {
		return Config{}, errors.New("this Cloudflare account has no workers.dev subdomain yet: open Workers & Pages in the Cloudflare dashboard once to choose one, then connect again (or enter a custom domain)")
	}
	if err != nil {
		return Config{}, fmt.Errorf("finding the account's workers.dev subdomain: %w", err)
	}
	enable := map[string]bool{"enabled": true, "previews_enabled": false}
	if err := api.do(ctx, http.MethodPost, base+"/workers/scripts/"+workerScript+"/subdomain", jsonReq(enable), nil); err != nil {
		return Config{}, fmt.Errorf("turning on the Worker's workers.dev URL: %w", err)
	}
	cfg.URL = "https://" + workerScript + "." + sub.Subdomain + ".workers.dev"
	return cfg, nil
}

// Disconnect deletes everything Connect made: every share, the domain, the
// Worker and the bucket. Something already gone counts as deleted, and one
// step failing does not stop the rest; the first failure is returned.
//
// The token is checked before anything is deleted. Emptying the bucket
// through the Worker needs only the saved secret, so a mistyped token would
// otherwise kill every link and then fail to remove the Worker and bucket,
// leaving the user with neither working links nor a clean account.
func (cf Cloudflare) Disconnect(ctx context.Context, token string, cfg Config) error {
	token = strings.TrimSpace(token)
	if token == "" {
		return errors.New("paste a Cloudflare API token")
	}
	api := cf.api(token)
	account, err := api.disconnectAccount(ctx, cfg.AccountID)
	if err != nil {
		return err
	}

	// Deleting the shares through the Worker first means the links die
	// even if the token cannot delete the bucket. The bucket goes below
	// anyway, so this failing changes nothing.
	if cfg.URL != "" && cfg.Secret != "" {
		NewClient(cfg, cf.HTTP).DeleteAll(ctx)
	}

	script, bucket := cfg.Script, cfg.Bucket
	if script == "" {
		script = workerScript
	}
	if bucket == "" {
		bucket = shareBucket
	}
	base := "/accounts/" + url.PathEscape(account)

	var errs []error
	if cfg.Domain != "" {
		if err := api.detachDomain(ctx, base, cfg.Domain, script); err != nil {
			errs = append(errs, fmt.Errorf("removing %s from the Worker: %w", cfg.Domain, err))
		}
	}
	err = api.do(ctx, http.MethodDelete, base+"/workers/scripts/"+url.PathEscape(script), nil, nil)
	var ae *apiError
	if err != nil && !(errors.As(err, &ae) && (ae.has(cfNotFound) || ae.Status == http.StatusNotFound)) {
		errs = append(errs, fmt.Errorf("deleting the Worker: %w", err))
	}
	if err := api.deleteBucket(ctx, base, bucket); err != nil {
		errs = append(errs, fmt.Errorf("deleting the R2 bucket: %w", err))
	}
	if len(errs) > 0 {
		return errs[0]
	}
	return nil
}

func (cf Cloudflare) api(token string) *cfAPI {
	base := strings.TrimRight(cf.API, "/")
	if base == "" {
		base = cloudflareAPI
	}
	hc := cf.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	return &cfAPI{base: base, http: hc, token: token}
}

type cfAccount struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// accounts lists the accounts the token can see. It is also the check that
// Cloudflare takes the token at all.
func (api *cfAPI) accounts(ctx context.Context) ([]cfAccount, error) {
	var accounts []cfAccount
	err := api.do(ctx, http.MethodGet, "/accounts?per_page=50", nil, &accounts)
	var ae *apiError
	if errors.As(err, &ae) && (ae.Status == http.StatusUnauthorized || ae.Status == http.StatusForbidden) {
		return nil, fmt.Errorf("Cloudflare refused the token: %w", err)
	}
	if err != nil {
		return nil, fmt.Errorf("finding the token's Cloudflare account: %w", err)
	}
	return accounts, nil
}

// disconnectAccount is the account to tear the host down on, once the
// token is known to reach it: the one the host was set up on when that was
// saved, else the token's one account.
func (api *cfAPI) disconnectAccount(ctx context.Context, saved string) (string, error) {
	if saved == "" {
		return api.account(ctx)
	}
	accounts, err := api.accounts(ctx)
	if err != nil {
		return "", err
	}
	for _, a := range accounts {
		if a.ID == saved {
			return saved, nil
		}
	}
	return "", errors.New("the token has no access to the Cloudflare account public sharing was set up on: make one on that account")
}

// account is the one account the token can see. A token on several
// accounts is refused rather than guessing which one the user meant.
func (api *cfAPI) account(ctx context.Context) (string, error) {
	accounts, err := api.accounts(ctx)
	if err != nil {
		return "", err
	}
	switch len(accounts) {
	case 0:
		return "", errors.New("the token has no access to any Cloudflare account: make one with the permissions the link sets up")
	case 1:
		return accounts[0].ID, nil
	}
	names := make([]string, len(accounts))
	for i, a := range accounts {
		names[i] = a.Name
	}
	return "", fmt.Errorf("the token can reach %d Cloudflare accounts (%s): make a token limited to the one account sharing should use", len(accounts), strings.Join(names, ", "))
}

// detachDomain removes every attachment of domain to script. None is not
// an error.
func (api *cfAPI) detachDomain(ctx context.Context, base, domain, script string) error {
	var domains []struct {
		ID       string `json:"id"`
		Hostname string `json:"hostname"`
		Service  string `json:"service"`
	}
	q := url.Values{"hostname": {domain}, "service": {script}}
	if err := api.do(ctx, http.MethodGet, base+"/workers/domains?"+q.Encode(), nil, &domains); err != nil {
		return err
	}
	for _, d := range domains {
		// The filter is the API's; checking again here means a filter it
		// ignored cannot take someone else's domain with it.
		if !strings.EqualFold(d.Hostname, domain) || d.Service != script {
			continue
		}
		err := api.do(ctx, http.MethodDelete, base+"/workers/domains/"+url.PathEscape(d.ID), nil, nil)
		var ae *apiError
		if err != nil && !(errors.As(err, &ae) && ae.Status == http.StatusNotFound) {
			return err
		}
	}
	return nil
}

// deleteBucket deletes bucket, emptying it first if it has anything in it.
// A bucket that is already gone is not an error.
func (api *cfAPI) deleteBucket(ctx context.Context, base, bucket string) error {
	path := base + "/r2/buckets/" + url.PathEscape(bucket)
	err := api.do(ctx, http.MethodDelete, path, nil, nil)
	var ae *apiError
	if err == nil || errors.As(err, &ae) && (ae.has(cfBucketNotFound) || ae.Status == http.StatusNotFound) {
		return nil
	}
	if !(errors.As(err, &ae) && (ae.has(cfBucketNotEmpty) || ae.Status == http.StatusConflict)) {
		return err
	}
	if err := api.emptyBucket(ctx, path); err != nil {
		return fmt.Errorf("emptying it: %w", err)
	}
	if err := api.do(ctx, http.MethodDelete, path, nil, nil); err != nil && !(errors.As(err, &ae) && ae.has(cfBucketNotFound)) {
		return err
	}
	return nil
}

// emptyBucket deletes every object in the bucket at path, a page at a time.
func (api *cfAPI) emptyBucket(ctx context.Context, path string) error {
	cursor := ""
	for {
		q := url.Values{"per_page": {"1000"}}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var objects []struct {
			Key string `json:"key"`
		}
		info, err := api.call(ctx, http.MethodGet, path+"/objects?"+q.Encode(), nil, &objects)
		if err != nil {
			return err
		}
		if len(objects) > 0 {
			keys := make([]string, len(objects))
			for i, o := range objects {
				keys[i] = o.Key
			}
			err := api.do(ctx, http.MethodDelete, path+"/objects", jsonReq(keys), nil)
			var ae *apiError
			// A key that went between listing and deleting (the
			// lifecycle rule, say) fails the call; the rest were deleted.
			if err != nil && !(errors.As(err, &ae) && ae.has(cfNotFound)) {
				return err
			}
		}
		var page struct {
			Cursor      string `json:"cursor"`
			IsTruncated *bool  `json:"is_truncated"`
		}
		if len(info) > 0 {
			json.Unmarshal(info, &page)
		}
		if len(objects) == 0 || page.Cursor == "" || page.Cursor == cursor || page.IsTruncated != nil && !*page.IsTruncated {
			return nil
		}
		cursor = page.Cursor
	}
}

// newSecret is the admin secret: 256 random bits, base64url.
func newSecret() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// workerUpload is the multipart body that uploads the embedded Worker as a
// module, bound to the bucket and the secret. It leaves out keep_bindings
// so connecting again replaces the old secret rather than keeping it.
func workerUpload(secret string) (*apiReq, error) {
	metadata, err := json.Marshal(map[string]any{
		"main_module":        "worker.js",
		"compatibility_date": workerCompatibilityDate,
		"bindings": []map[string]string{
			{"type": "r2_bucket", "name": "BUCKET", "bucket_name": shareBucket},
			{"type": "secret_text", "name": "UPLOAD_SECRET", "text": secret},
		},
	})
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	parts := []struct {
		disposition, contentType string
		body                     []byte
	}{
		{`form-data; name="metadata"`, "application/json", metadata},
		{`form-data; name="worker.js"; filename="worker.js"`, "application/javascript+module", workerJS},
	}
	for _, p := range parts {
		h := textproto.MIMEHeader{}
		h.Set("Content-Disposition", p.disposition)
		h.Set("Content-Type", p.contentType)
		pw, err := w.CreatePart(h)
		if err != nil {
			return nil, err
		}
		if _, err := pw.Write(p.body); err != nil {
			return nil, err
		}
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return &apiReq{contentType: w.FormDataContentType(), body: buf.Bytes()}, nil
}

// normaliseDomain turns what a user might type for a domain ("Share.Example.com",
// "https://share.example.com/") into a bare hostname. ok is false when what
// is left is not one.
func normaliseDomain(s string) (string, bool) {
	s = strings.ToLower(strings.TrimSpace(s))
	for _, scheme := range []string{"https://", "http://"} {
		s = strings.TrimPrefix(s, scheme)
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimSuffix(s, ".")
	if len(s) > 253 || !hostnamePattern.MatchString(s) {
		return "", false
	}
	return s, true
}

// hostnamePattern is two or more DNS labels.
var hostnamePattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// cfAPI makes calls to the Cloudflare API with one token.
type cfAPI struct {
	base  string
	http  *http.Client
	token string
}

type apiReq struct {
	contentType string
	body        []byte
}

func jsonReq(v any) *apiReq {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return &apiReq{contentType: "application/json", body: b}
}

// apiError is Cloudflare refusing a call. It carries every error the reply
// listed, so callers can act on a code that is not the first.
type apiError struct {
	Status int
	Errors []cfError
}

type cfError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *apiError) Error() string {
	if len(e.Errors) == 0 {
		return fmt.Sprintf("Cloudflare answered %d %s", e.Status, http.StatusText(e.Status))
	}
	first := e.Errors[0]
	return fmt.Sprintf("%s (Cloudflare error %d)", first.Message, first.Code)
}

func (e *apiError) has(code int) bool {
	for _, c := range e.Errors {
		if c.Code == code {
			return true
		}
	}
	return false
}

func (e *apiError) mentions(s string) bool {
	for _, c := range e.Errors {
		if strings.Contains(strings.ToLower(c.Message), s) {
			return true
		}
	}
	return false
}

// do makes a call and decodes its result into out, when out is not nil.
func (api *cfAPI) do(ctx context.Context, method, path string, body *apiReq, out any) error {
	_, err := api.call(ctx, method, path, body, out)
	return err
}

// maxAPIReply caps how much of a Cloudflare reply is read.
const maxAPIReply = 8 << 20

// call makes a call, decodes its result into out, and returns its raw
// result_info. A reply that is not a 2xx with success true is an *apiError.
func (api *cfAPI) call(ctx context.Context, method, path string, body *apiReq, out any) (json.RawMessage, error) {
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body.body)
	}
	req, err := http.NewRequestWithContext(ctx, method, api.base+path, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+api.token)
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", body.contentType)
	}
	resp, err := api.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("reaching Cloudflare: %w", err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxAPIReply))
	if err != nil {
		return nil, fmt.Errorf("reading Cloudflare's reply: %w", err)
	}
	var env struct {
		Success    bool            `json:"success"`
		Errors     []cfError       `json:"errors"`
		Result     json.RawMessage `json:"result"`
		ResultInfo json.RawMessage `json:"result_info"`
	}
	jerr := json.Unmarshal(b, &env)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || jerr != nil || !env.Success {
		return nil, &apiError{Status: resp.StatusCode, Errors: env.Errors}
	}
	if out != nil && len(env.Result) > 0 && string(env.Result) != "null" {
		if err := json.Unmarshal(env.Result, out); err != nil {
			return nil, fmt.Errorf("reading Cloudflare's reply: %w", err)
		}
	}
	return env.ResultInfo, nil
}
