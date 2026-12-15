package a

import (
	"context"
	"net/http"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/usecase"
)

type placed struct{}

func (placed) Metadata() event.Metadata { return event.Metadata{} }

type badUC struct{ db *database.DB }

func (u badUC) Execute(ctx context.Context, _ fw.Context, _ usecase.Authorized[struct{}], db *database.DB) (*usecase.Plan[placed], error) {
	_, _ = db.Pool().Exec(ctx, "DELETE FROM orders") // want `usecase\.Execute must not call pgxpool\.Pool\.Exec directly`
	_, _ = u.db.Pool().Begin(ctx)                    // want `usecase\.Execute must not call pgxpool\.Pool\.Begin directly`
	return usecase.NoChange[placed](), nil
}

func (u badUC) Load(ctx context.Context, _ fw.Context, _ usecase.Authorized[struct{}], db *database.DB) (int, bool, error) {
	_, _ = db.Pool().Exec(ctx, "UPDATE orders SET status = 'x'") // want `usecase\.Load must not call pgxpool\.Pool\.Exec directly`
	return 0, false, nil
}

func goodReadHandler(db *database.DB) func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
	return func(ctx context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		var n int
		_ = db.Pool().QueryRow(ctx, "SELECT 1").Scan(&n)
		return httpfw.NoBody{}, nil
	}
}

func badOpHandler(db *database.DB) func(context.Context, fw.Context, httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
	return func(ctx context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (httpfw.NoBody, error) {
		_, _ = db.Pool().Exec(ctx, "INSERT INTO orders VALUES (1)") // want `HTTP handler must not call pgxpool\.Pool\.Exec directly`
		return httpfw.NoBody{}, nil
	}
}

func badRawHandler(db *database.DB) httpfw.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		_, _ = db.Pool().Begin(r.Context()) // want `HTTP handler must not call pgxpool\.Pool\.Begin directly`
		return nil
	}
}
