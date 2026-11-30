package server

import "testing"

// The ledger is what stops a retried mutation running twice, so the exemption
// list is the one place a mistake would be silent and expensive. This pins the
// property that matters: nothing that changes anything is ever exempt.
func TestOnlyPolledReadsSkipTheCommandLedger(t *testing.T) {
	if !pollingCommand("thread_pr") {
		t.Fatal("the polled pull-request lookup writes a ledger row every two minutes")
	}
	for _, mutation := range []string{
		"prompt", "delete_thread", "force_delete_thread", "cleanup_thread",
		"close_thread", "create_thread", "save_project", "save_user_config",
		"resolve_permission", "cancel",
		"set_thread_pinned", "rename_thread", "set_thread_position",
		"add_project", "delete_project",
		"set_agent_pinned", "set_agent_position",
	} {
		if pollingCommand(mutation) {
			t.Fatalf("%q changes something and must keep its replay guarantee", mutation)
		}
	}
}
