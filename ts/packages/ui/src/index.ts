/**
 * The server-rendered UI as a framework module (server-rendered UI contract sections 5, 6, 8, 12, 18 and 21): it
 * wires the assets, `@seroni/views` and `@seroni/kit` into an application as a module that declares itself like the
 * others, serves the static files on routes, hands back the `Views` the handlers render with, and adds what only an
 * application on the framework can: the shell user ({@link shellUser}), the mapping of a use case's error to what a
 * page shows ({@link classify}, {@link Ui.fail}) and the live bridge ({@link live}).
 *
 * ```ts
 * const ui = app.module(UiModule);                                  // declaring
 * ...
 * const built = ui.build(boot, { look, views: { shell, login: { path: "/auth/login" } } }); // in the build function
 * http.build(boot, { routes: [...built.value.routes(), ...pages], ... });
 * return built.value.views.page(req, "Orders", ordersPage(rows));    // in a handler
 * ```
 *
 * Live pages (section 21): a service holds no push stream. Give the module the platform's push gateway address and
 * a page updates the moment a push arrives: the browser listens at the gateway and a push makes Datastar fetch the
 * fragment again.
 *
 * ```ts
 * const built = ui.build(boot, { look, pushGateway });              // "" when the platform module is disabled
 * const live = must(PushListeners.create(built.value, pushes));     // the ticket route: mount live.routes()
 * live.listener("board-live", "/orders", "orders:board");           // in a page of the application's own
 * ```
 *
 * Without a gateway address nothing changes: {@link live} and the components' streams re-render on a poll.
 */
export * from "./module.ts";
export * from "./push.ts";
export * from "./live.ts";
export * from "./failure.ts";
export * from "./user.ts";
export * from "./longruns.ts";
export * from "./workflows.ts";
