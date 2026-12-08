package publicshare

import _ "embed"

// workerJS is the share host's Worker, uploaded as is by Connect.
//
//go:embed worker/worker.js
var workerJS []byte
