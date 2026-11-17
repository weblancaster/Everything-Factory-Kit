package discover

import "github.com/weblancaster/Everything-Factory-Kit/internal/interview"

func intentFor(packs []string, goals ...string) interview.Intent {
	return interview.Intent{Packs: packs, Goals: goals}
}
