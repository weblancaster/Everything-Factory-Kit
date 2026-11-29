package cli

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/market"
)

// Seams: tests swap these. packGH runs the human's own gh.
var (
	packGH    = runGH
	packSleep = time.Sleep
	packNow   = time.Now
)

// runGH runs gh with prompts off and returns stdout; on failure the error is gh's first stderr line.
func runGH(ctx context.Context, stdin []byte, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		first, _, _ := strings.Cut(msg, "\n")
		return out.String(), errors.New(first)
	}
	return out.String(), nil
}

// packPublish opens a pull request on the registry with the human's own gh login: fork (unless
// the human owns the registry), sync the fork, branch, write packs/<id>/pack.json, open the PR.
func packPublish(ctx context.Context, p market.Pack, out io.Writer) error {
	// raw: one gh call, at most 30 s (a stalled credential helper must not hang the app).
	raw := func(stdin []byte, args ...string) (string, error) {
		c, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return packGH(c, stdin, args...)
	}
	gh := func(step string, stdin []byte, args ...string) (string, error) {
		s, err := raw(stdin, args...)
		if err != nil {
			return "", efkerr.New("MARKET_PUBLISH_FAILED", step+": "+err.Error())
		}
		return strings.TrimSpace(s), nil
	}
	if _, err := raw(nil, "auth", "status"); err != nil {
		return efkerr.New("GH_AUTH_MISSING", "gh auth status: "+err.Error())
	}
	login, err := gh("read your GitHub login", nil, "api", "user", "--jq", ".login")
	if err != nil {
		return err
	}
	p.Author = login
	if err := market.Validate(p); err != nil {
		return err
	}
	body, _ := json.MarshalIndent(p, "", "  ")
	body = append(body, '\n')
	if len(body) > market.MaxPackBytes {
		return efkerr.New("MARKET_PACK_INVALID", "pack is over 64 KB")
	}
	// Only the author updates a pack (the registry's check refuses another author's PR anyway).
	cur, err := raw(nil, "api", "repos/"+market.RegistryRepo+"/contents/packs/"+p.ID+"/pack.json", "--jq", ".content")
	switch {
	case err != nil && !strings.Contains(err.Error(), "404"):
		return efkerr.New("MARKET_PUBLISH_FAILED", "read packs/"+p.ID+" on "+market.RegistryRepo+": "+err.Error())
	case err == nil:
		b, _ := base64.StdEncoding.DecodeString(strings.ReplaceAll(strings.TrimSpace(cur), "\n", ""))
		var owner struct {
			Author string `json:"author"`
		}
		_ = json.Unmarshal(b, &owner)
		if !strings.EqualFold(owner.Author, login) {
			return efkerr.New("MARKET_PUBLISH_FAILED", "pack id "+p.ID+" belongs to @"+owner.Author+"; pick another id")
		}
	}
	repo := market.RegistryRepo
	if !strings.EqualFold(login, market.RegistryOwner) {
		repo = login + "/" + market.RegistryName
		isFork, err := raw(nil, "api", "repos/"+repo, "--jq", ".fork")
		switch {
		case err != nil:
			if _, err := gh("fork "+market.RegistryRepo, nil, "repo", "fork", market.RegistryRepo, "--clone=false"); err != nil {
				return err
			}
		case strings.TrimSpace(isFork) != "true":
			return efkerr.New("MARKET_PUBLISH_FAILED", repo+" exists and is not a fork of "+market.RegistryRepo)
		}
		// A new fork takes a few seconds to appear; sync it with the registry's main.
		for try := 1; ; try++ {
			_, err := gh("sync "+repo, nil, "api", "-X", "POST", "repos/"+repo+"/merge-upstream", "-f", "branch=main")
			if err == nil {
				break
			}
			if try == 5 {
				return err
			}
			packSleep(3 * time.Second)
		}
	}
	sha, err := gh("read main", nil, "api", "repos/"+repo+"/git/ref/heads/main", "--jq", ".object.sha")
	if err != nil {
		return err
	}
	branch := "pack-" + p.ID + "-" + strconv.FormatInt(packNow().Unix(), 10)
	if _, err := gh("create branch "+branch, nil, "api", "-X", "POST", "repos/"+repo+"/git/refs", "-f", "ref=refs/heads/"+branch, "-f", "sha="+sha); err != nil {
		return err
	}
	path := "repos/" + repo + "/contents/packs/" + p.ID + "/pack.json"
	put := map[string]string{"message": "pack: " + p.ID, "content": base64.StdEncoding.EncodeToString(body), "branch": branch}
	if old, err := raw(nil, "api", path+"?ref="+branch, "--jq", ".sha"); err == nil && strings.TrimSpace(old) != "" {
		put["sha"] = strings.TrimSpace(old) // an update of the author's own published pack
	}
	putBody, _ := json.Marshal(put)
	if _, err := gh("write packs/"+p.ID+"/pack.json", putBody, "api", "-X", "PUT", path, "--input", "-"); err != nil {
		return err
	}
	head := branch
	if repo != market.RegistryRepo {
		head = login + ":" + branch
	}
	prBody := "Submitted with `efk pack publish`.\n\n- id: `" + p.ID + "`\n- workflows: " + strconv.Itoa(len(p.Workflows)) +
		"\n\nThe registry owner reviews every pack before it is listed."
	url, err := gh("open the pull request", nil, "pr", "create", "--repo", market.RegistryRepo, "--head", head, "--base", "main",
		"--title", "pack: "+p.ID+" ("+p.Name+")", "--body", prBody)
	if err != nil {
		return err
	}
	lines := strings.Split(url, "\n")
	return writeJSON(out, map[string]any{"pr_url": strings.TrimSpace(lines[len(lines)-1]), "id": p.ID, "author": login, "branch": branch})
}
