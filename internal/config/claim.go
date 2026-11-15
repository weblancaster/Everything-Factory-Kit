package config

import (
	"encoding/json"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// ClaimFields builds the config record a `claimed` event carries: the effective config is stored
// as a blob (config_sha256), next to the applied baseline sha, the role's model/harness, and the
// overrides in force. The worker spawn that emits it lands in M4b.
func ClaimFields(eff *Config, appliedSHA string, ov []Override, role string, blobs eventlog.Blobs) (eventlog.RunData, error) {
	body, err := json.Marshal(eff)
	if err != nil {
		return eventlog.RunData{}, err
	}
	sha, err := blobs.Put(body)
	if err != nil {
		return eventlog.RunData{}, err
	}
	r := eff.Roles[role]
	d := eventlog.RunData{ConfigSHA256: sha, AppliedSHA256: appliedSHA, Model: r.Model, Harness: r.Harness}
	d.Role = role
	for _, o := range ov {
		d.Overrides = append(d.Overrides, o.String())
	}
	return d, nil
}
