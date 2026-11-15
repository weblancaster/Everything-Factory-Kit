package store

import (
	"context"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

type Store interface {
	Board(ctx context.Context) (board.Board, error)
	Mutate(ctx context.Context, m Meta, fn func(tx *Tx) error) error
	Tail(ctx context.Context, afterSeq uint64, fn func(eventlog.Event) error) error
}

type Meta struct {
	Actor         eventlog.Actor
	OpID          string
	ExpectVersion *uint64
	Now           func() time.Time
}

// Tx is the view fn gets inside Mutate. Read tx.Board; change state only through Emit.
type Tx struct {
	Board board.Board
	Now   time.Time
	emit  func(typ string, data any) (eventlog.Event, error)
}

func (t *Tx) Emit(typ string, data any) (eventlog.Event, error) { return t.emit(typ, data) }
