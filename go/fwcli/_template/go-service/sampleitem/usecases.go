package sampleitem

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/id"
	"seroni.logres.io/go/usecase"
)

// The error codes the use cases answer with. A caller reads the code, never the message.
var (
	TitleRequired = usecase.MustErrorCode("TITLE_REQUIRED")
	TitleTooLong  = usecase.MustErrorCode("TITLE_TOO_LONG")
	NotFound      = usecase.MustErrorCode("SAMPLE_ITEM_NOT_FOUND")
)

// ReviewJob is the code of the review timer's dispatch job. It starts with the application's code:
// the platform signs a job that has no subscription with that application's service account.
const ReviewJob = "sample-app:sample-domain:sample-item:review"

// ReviewAfter is how long after it was opened a sample item is looked at again.
const ReviewAfter = 7 * 24 * time.Hour

// Review is the review timer: how long after opening a sample item is looked at again, and the
// dispatch job's target, the address of this service's review endpoint. The build function asks
// the platform module for the address (Platform.DispatchTarget) and hands it in as a value.
type Review struct {
	After  time.Duration
	Target string
}

// Store is what the use cases load and write sample items with: [Repository] in the service.
type Store = usecase.Repository[SampleItem, ID]

// Deps are what the use cases are made of. The build function makes them once, from the Boot's
// clock and ids, so a test that fixes the clock fixes every instant the use cases write.
type Deps struct {
	Store  Store
	Ids    *fw.Ids
	Events *event.Factory
	Clock  fw.Clock
	Review Review
}

// UseCases are the only way a sample item changes: the pages, the JSON operations and the
// receiver all run them, and each checks the permission it needs itself.
type UseCases struct {
	Open  *usecase.Defined[OpenCmd, Opened]
	Close *usecase.Defined[CloseCmd, Closed]
	Flag  *usecase.Defined[FlagCmd, Flagged]
}

// NewUseCases defines the three use cases on the runner.
func NewUseCases(r *usecase.Runner, d Deps) (*UseCases, error) {
	opened, err := usecase.Define(r, openUseCase{d})
	if err != nil {
		return nil, err
	}
	closed, err := usecase.DefineLoaded(r, closeUseCase{Deps: d})
	if err != nil {
		return nil, err
	}
	// The receiver runs Flag: nobody is waiting to reload a form, so a conflict is retried.
	retry, err := usecase.Retry(3, 25*time.Millisecond)
	if err != nil {
		return nil, err
	}
	flagged, err := usecase.DefineLoaded(r, flagUseCase{Deps: d}, usecase.WithConflictPolicy(retry))
	if err != nil {
		return nil, err
	}
	return &UseCases{Open: opened, Close: closed, Flag: flagged}, nil
}

func notFound() *usecase.Error {
	return usecase.NotFound(NotFound, "There is no such sample item.")
}

// load reads a sample item of the caller's client; another client's is missing, like one that
// does not exist.
func load(ctx context.Context, store Store, cx fw.Context, db *database.DB, raw string) (usecase.Loaded[SampleItem], bool, error) {
	itemID, ok := ParseID(raw)
	if !ok {
		return usecase.Loaded[SampleItem]{}, false, nil
	}
	return store.Find(ctx, db, cx.Client(), itemID)
}

// ---- open ---------------------------------------------------------------------------------------

type openUseCase struct{ Deps }

func (openUseCase) Name() usecase.Name {
	return usecase.MustName("open-sample-item")
}

func (openUseCase) Validate(_ context.Context, _ fw.Context, c OpenCmd) error {
	switch title := strings.TrimSpace(c.Title); {
	case title == "":
		return usecase.Validation(TitleRequired, "A title is required.").WithDetails(map[string]string{"title": "A title is required."})
	case utf8.RuneCountInString(title) > TitleMax:
		return usecase.Validation(TitleTooLong, "The title is too long.").WithDetails(map[string]string{"title": "The title is too long."})
	}
	return nil
}

func (openUseCase) Authorize(_ context.Context, cx fw.Context, _ usecase.Valid[OpenCmd]) (usecase.Grant, error) {
	return usecase.Require(cx, Manage)
}

// Execute opens the sample item and sets its review timer: a dispatch job to this service's own
// review endpoint that the platform holds until it is due. It is in the plan, so it is written in
// the transaction that stores the sample item, or not at all.
func (u openUseCase) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[OpenCmd], _ *database.DB) (*usecase.Plan[Opened], error) {
	now := u.Clock.Now()
	item := NewSampleItem(id.New[Kind](u.Ids), strings.TrimSpace(a.Command().Title), now)
	reviewAt := now.Add(u.Review.After)
	timer, err := usecase.NewDispatchJob(ReviewJob, u.Review.Target,
		usecase.ScheduledFor(reviewAt),
		usecase.IdempotencyKey("review:"+item.ID.String()),
		usecase.JSONPayload(reviewData{ID: item.ID.String()}))
	if err != nil {
		return nil, err
	}
	ev := Opened{Meta: u.Events.Metadata(cx, OpenedType, item.ID.String()), ID: item.ID.String(), Title: item.Title, ReviewAt: reviewAt}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, item), u.Store)).Dispatch(timer), nil
}

// ---- close --------------------------------------------------------------------------------------

type closeUseCase struct {
	Deps
	// Whoever may manage the client's sample items may close any of them.
	usecase.NoRecordCheck[CloseCmd, usecase.Loaded[SampleItem]]
}

func (closeUseCase) Name() usecase.Name {
	return usecase.MustName("close-sample-item")
}

func (closeUseCase) Validate(context.Context, fw.Context, CloseCmd) error { return nil }

func (closeUseCase) Authorize(_ context.Context, cx fw.Context, _ usecase.Valid[CloseCmd]) (usecase.Grant, error) {
	return usecase.Require(cx, Manage)
}

func (u closeUseCase) Load(ctx context.Context, cx fw.Context, a usecase.Authorized[CloseCmd], db *database.DB) (usecase.Loaded[SampleItem], bool, error) {
	return load(ctx, u.Store, cx, db, a.Command().ID)
}

func (closeUseCase) WhenMissing() *usecase.Error { return notFound() }

// Execute closes an open sample item. Closing one that is closed already changes nothing: a
// repeated request is not a failure, so it is no change, not a business-rule error.
func (u closeUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[CloseCmd], loaded usecase.Loaded[SampleItem], _ *database.DB) (*usecase.Plan[Closed], error) {
	item := loaded.Get()
	if item.Status == StatusClosed {
		return usecase.NoChangeBecause[Closed]("the sample item is closed already"), nil
	}
	ev := Closed{Meta: u.Events.Metadata(cx, ClosedType, item.ID.String()), ID: item.ID.String()}
	return usecase.NewPlan(ev, usecase.Update(loaded.With(item.Close(u.Clock.Now())), u.Store)), nil
}

// ---- flag ---------------------------------------------------------------------------------------

type flagUseCase struct {
	Deps
	// The receiver acts for the delivery's client: any of its sample items.
	usecase.NoRecordCheck[FlagCmd, usecase.Loaded[SampleItem]]
}

func (flagUseCase) Name() usecase.Name {
	return usecase.MustName("flag-sample-item")
}

func (flagUseCase) Validate(context.Context, fw.Context, FlagCmd) error { return nil }

// Authorize admits only the application's service principal, which a receiver runs as.
func (flagUseCase) Authorize(_ context.Context, cx fw.Context, _ usecase.Valid[FlagCmd]) (usecase.Grant, error) {
	return usecase.RequireService(cx)
}

func (u flagUseCase) Load(ctx context.Context, cx fw.Context, a usecase.Authorized[FlagCmd], db *database.DB) (usecase.Loaded[SampleItem], bool, error) {
	return load(ctx, u.Store, cx, db, a.Command().ID)
}

func (flagUseCase) WhenMissing() *usecase.Error { return notFound() }

// Execute decides from the state it finds, because a timer cannot be taken back: a sample item
// closed or flagged since the timer was set is no change.
func (u flagUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[FlagCmd], loaded usecase.Loaded[SampleItem], _ *database.DB) (*usecase.Plan[Flagged], error) {
	item := loaded.Get()
	if item.Status == StatusClosed || item.Flagged {
		return usecase.NoChangeBecause[Flagged]("the sample item is closed or flagged already"), nil
	}
	ev := Flagged{Meta: u.Events.Metadata(cx, FlaggedType, item.ID.String()), ID: item.ID.String()}
	return usecase.NewPlan(ev, usecase.Update(loaded.With(item.Flag(u.Clock.Now())), u.Store)), nil
}
