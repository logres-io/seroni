import { permission } from "@seroni/core";
import {
  Arr,
  Bool,
  Bytes,
  Check,
  DateOnly,
  DateTime,
  Decimal,
  Dflt,
  Disc,
  Doc,
  Duration,
  Enum,
  Int,
  Int64,
  Int32,
  Json,
  MapOf,
  Num,
  OneOf,
  Opt,
  Rec,
  Str,
  Text,
  UniqueArr,
  Uuid,
  Lit,
  ApplicationCodeText,
  ClientIdText,
  CorrelationIdText,
  PrincipalIdText,
  genericName,
  bearer,
  cookie,
  httpBasic,
  operation,
  type SecurityDecl,
} from "../src/index.ts";

export const Colour = Enum(["RED", "GREEN", "BLUE"]);
export const Money = Doc(Text({ rawPattern: "^-?[0-9]+\\.[0-9]{2}$" }), "an amount with two decimals");

export const Scalars = Rec("Scalars", {
  text: Str(),
  flag: Bool(),
  maybeFlag: Opt(Bool()),
  count: Int32(),
  maybeCount: Opt(Int32()),
  big: Int(),
  maybeBig: Opt(Int()),
  ratio: Num(),
  maybeRatio: Opt(Num()),
  amount: Decimal(),
  at: DateTime(),
  day: DateOnly(),
  timeout: Duration(),
  uuid: Uuid(),
  blob: Bytes(),
  anything: Json(),
  colour: Colour,
  price: Money,
});

export const Ids = Rec("Ids", {
  client: ClientIdText(),
  principal: PrincipalIdText(),
  application: ApplicationCodeText(),
  correlation: CorrelationIdText(),
});

export const Line = Rec("Line", {
  sku: Text({ notBlank: true }),
  quantity: Int32({ minimum: 1, maximum: 99 }),
});

export const Collections = Rec("Collections", {
  tags: Arr(Str()),
  counts: Arr(Int32()),
  colours: UniqueArr(Colour),
  totals: MapOf(Int()),
  lines: Arr(Line),
  groups: MapOf(Arr(Str())),
});

export const Shape = Disc("Shape", "kind", {
  square: Rec("ShapeSquare", { side: Num(), label: Opt(Str()) }),
  circle: Rec("ShapeCircle", { radius: Num() }),
});

export const Widget = Rec("Widget", {
  id: Str(),
  name: Str(),
  shape: Shape,
  scalars: Scalars,
  ids: Ids,
  collections: Collections,
  note: Opt(Str()),
});

export const WidgetPage = Rec(genericName("CursorPage", Widget), {
  items: Arr(Widget),
  hasMore: Bool(),
  nextCursor: Opt(Str()),
});

export const WidgetBody = Rec("WidgetBody", {
  name: Text({ notBlank: true, maxLength: 100 }),
  code: Text({ minLength: 3, maxLength: 12, pattern: "[A-Z][A-Z0-9-]*" }),
  note: Opt(Text({ maxLength: 500 })),
  quantity: Int32({ minimum: 1, maximum: 1000 }),
  ratio: Num({ minimum: 0.5, maximum: 2.5 }),
  tags: Arr(Text({ maxLength: 20 }), { minItems: 1, maxItems: 5 }),
  colour: Text({ oneOf: ["red", "green"] }),
  shape: Shape,
  line: Line,
  lines: Arr(Line),
  free: Check(Text(), { code: "NOT_FREE", message: "is not free", valid: (v: string) => v !== "x" }),
});

export const NoteBody = Rec("NoteBody", { note: Opt(Text({ maxLength: 500 })) });
export const Pong = Rec("Pong", { at: DateTime() });

const manage = permission("fixture:widget:manage");
const context = { context: true } as const;
const manageAuth = { context: true, permission: manage } as const;

export const listWidgets = operation({
  id: "listWidgets",
  method: "GET",
  path: "/api/widgets",
  summary: "List widgets",
  tags: ["widgets"],
  query: {
    colour: Opt(Colour),
    limit: Dflt(Int32(), 20),
    cursor: Opt(Str()),
    status: Arr(Colour),
    includeArchived: Dflt(Bool(), false),
  },
  response: WidgetPage,
});

export const getWidget = operation({
  id: "getWidget",
  method: "GET",
  path: "/api/widgets/{id}",
  summary: "Read a widget",
  tags: ["widgets"],
  params: { id: Str() },
  response: Widget,
  auth: context,
  errors: [{ status: 404, code: "WIDGET_NOT_FOUND", message: "no widget has this id" }],
});

export const createWidget = operation({
  id: "createWidget",
  method: "POST",
  path: "/api/widgets",
  summary: "Create a widget",
  tags: ["widgets"],
  body: WidgetBody,
  response: Widget,
  status: 201,
  auth: manageAuth,
  errors: [
    { status: 409, code: "NAME_TAKEN", message: "a widget has this name" },
    { status: 409, code: "CODE_TAKEN", message: "a widget has this code" },
  ],
});

export const replaceWidget = operation({
  id: "replaceWidget",
  method: "PUT",
  path: "/api/widgets/{id}",
  tags: ["widgets"],
  params: { id: Str() },
  body: WidgetBody,
  response: Widget,
  auth: manageAuth,
});

export const noteWidget = operation({
  id: "noteWidget",
  method: "PATCH",
  path: "/api/widgets/{id}/note",
  tags: ["widgets"],
  params: { id: Str() },
  body: NoteBody,
  response: Widget,
  status: 202,
  auth: manageAuth,
});

export const deleteWidget = operation({
  id: "deleteWidget",
  method: "DELETE",
  path: "/api/widgets/{id}",
  tags: ["widgets"],
  params: { id: Str() },
  auth: manageAuth,
});

export const getWidgetShape = operation({
  id: "getWidgetShape",
  method: "GET",
  path: "/api/widgets/{id}/shapes/{index}",
  tags: ["shapes"],
  params: { id: Str(), index: Int32() },
  query: { after: Int64() },
  response: Shape,
  auth: context,
});

export const ping = operation({
  id: "ping",
  method: "POST",
  path: "/api/ping",
  summary: "Answer at once",
  description: "A public operation without a body or parameters: only the default response.",
  response: Pong,
});

export const getWidgetByColour = operation({
  id: "getWidgetByColour",
  method: "GET",
  path: "/api/colours/{colour}/{version}",
  params: { version: Int64(), colour: Colour },
  response: Widget,
  auth: context,
});

export const fixtureOperations = [
  listWidgets,
  getWidget,
  createWidget,
  replaceWidget,
  noteWidget,
  deleteWidget,
  getWidgetShape,
  ping,
  getWidgetByColour,
] as const;

export const fixtureSecurity: readonly SecurityDecl[] = [
  { name: "basic", scheme: httpBasic() },
  { name: "bearer", scheme: bearer("JWT") },
  { name: "session", scheme: cookie("__Host-fw_session") },
];

// ---- the framework's own operations (sessions contract section 4.5) -----------------------------

export const AuthPrincipal = Rec("AuthPrincipal", {
  id: Str(),
  kind: Enum(["USER", "SERVICE"]),
  name: Opt(Str()),
  email: Opt(Str()),
});
export const AuthCsrf = Rec("AuthCsrf", { mode: Lit("fetch-metadata"), jsonBodies: Lit(true) });
export const AuthSessionAuthenticated = Rec("AuthSessionAuthenticated", {
  authenticated: Lit(true),
  principal: AuthPrincipal,
  tier: Opt(Enum(["ANCHOR", "PARTNER", "CLIENT"])),
  client: Str(),
  clients: Arr(Str()),
  applications: Arr(Str()),
  roles: Arr(Str()),
  permissions: Arr(Str()),
  authTime: DateTime(),
  expiresAt: DateTime(),
  idleExpiresAt: DateTime(),
  csrf: AuthCsrf,
});
export const AuthSessionAnonymous = Rec("AuthSessionAnonymous", {
  authenticated: Lit(false),
  loginUrl: Str(),
});
export const AuthSession = OneOf("AuthSession", [AuthSessionAuthenticated, AuthSessionAnonymous]);
export const AuthLogout = Rec("AuthLogout", { loggedOut: Lit(true), endSessionUrl: Opt(Str()) });

export const getAuthSession = operation({
  id: "getAuthSession",
  method: "GET",
  path: "/auth/session",
  summary: "Read the browser session",
  tags: ["auth"],
  response: AuthSession,
});

export const logout = operation({
  id: "logout",
  method: "POST",
  path: "/auth/logout",
  summary: "Sign out of the application",
  tags: ["auth"],
  response: AuthLogout,
  errors: [
    { status: 403, code: "CROSS_ORIGIN_REQUEST", message: "the request did not come from this application's pages" },
    { status: 415, code: "UNSUPPORTED_MEDIA_TYPE", message: "a request body must be JSON" },
  ],
});

export const authSecurity: readonly SecurityDecl[] = [
  { name: "session", scheme: cookie("__Host-fw_session") },
  { name: "bearer", scheme: bearer("JWT") },
];

// ---- orders-demo ---------------------------------------------------------------------------------

const OrderStatus = Enum(["OPEN", "CANCELLED"]);
export const OrderLineView = Rec("OrderLineView", {
  lineId: Str(),
  sku: Str(),
  quantity: Int32(),
  unitPriceCents: Int(),
  totalCents: Int(),
});
export const OrderView = Rec("OrderView", {
  id: Str(),
  customer: Str(),
  status: OrderStatus,
  version: Int(),
  lines: Arr(OrderLineView),
  totalCents: Int(),
});
export const OrderSummaryView = Rec("OrderSummaryView", {
  id: Str(),
  customer: Str(),
  status: OrderStatus,
  version: Int(),
  lineCount: Int32(),
  totalCents: Int(),
  firstSku: Opt(Str()),
});
export const PageOrderSummaryView = Rec(genericName("Page", OrderSummaryView), {
  items: Arr(OrderSummaryView),
  nextCursor: Opt(Str()),
});
export const PlaceOrderBody = Rec("PlaceOrderBody", { customer: Text({ notBlank: true, maxLength: 200 }) });
export const CancelOrderBody = Rec("CancelOrderBody", { reason: Text({ notBlank: true, maxLength: 500 }) });
export const AddLineBody = Rec("AddLineBody", {
  sku: Text({ notBlank: true, maxLength: 64, pattern: "[A-Z0-9][A-Z0-9-]*" }),
  quantity: Int32({ minimum: 1, maximum: 10000 }),
  unitPriceCents: Int({ minimum: 0, maximum: 100000000 }),
});

const read = { context: true, permission: permission("orders:order:read") } as const;
const manageOrders = { context: true, permission: permission("orders:order:manage") } as const;
const staleAggregate = "the order was changed by someone else; reload it and try again";

export const listOrders = operation({
  id: "listOrders",
  method: "GET",
  path: "/api/orders",
  summary: "List the client's orders",
  tags: ["orders"],
  query: { status: Opt(OrderStatus), limit: Dflt(Int32(), 50), after: Opt(Str()) },
  response: PageOrderSummaryView,
  auth: read,
});
export const placeOrder = operation({
  id: "placeOrder",
  method: "POST",
  path: "/api/orders",
  summary: "Place an order",
  tags: ["orders"],
  body: PlaceOrderBody,
  response: OrderView,
  status: 201,
  auth: manageOrders,
});
export const getOrder = operation({
  id: "getOrder",
  method: "GET",
  path: "/api/orders/{orderId}",
  summary: "Read an order",
  tags: ["orders"],
  params: { orderId: Str() },
  response: OrderView,
  auth: read,
  errors: [{ status: 404, code: "ORDER_NOT_FOUND", message: "there is no such order" }],
});
export const cancelOrder = operation({
  id: "cancelOrder",
  method: "POST",
  path: "/api/orders/{orderId}/cancel",
  summary: "Cancel an open order",
  tags: ["orders"],
  params: { orderId: Str() },
  body: CancelOrderBody,
  response: OrderView,
  auth: manageOrders,
  errors: [
    { status: 404, code: "ORDER_NOT_FOUND", message: "there is no such order" },
    { status: 409, code: "ORDER_NOT_OPEN", message: "the order is already cancelled" },
    { status: 409, code: "STALE_AGGREGATE", message: staleAggregate },
  ],
});
export const addOrderLine = operation({
  id: "addOrderLine",
  method: "POST",
  path: "/api/orders/{orderId}/lines",
  summary: "Add a line to an open order",
  tags: ["orders"],
  params: { orderId: Str() },
  body: AddLineBody,
  response: OrderView,
  auth: manageOrders,
  errors: [
    { status: 404, code: "ORDER_NOT_FOUND", message: "there is no such order" },
    { status: 409, code: "ORDER_NOT_OPEN", message: "the order is cancelled and cannot change" },
    { status: 409, code: "STALE_AGGREGATE", message: staleAggregate },
  ],
});

export const ordersOperations = [listOrders, placeOrder, getOrder, cancelOrder, addOrderLine] as const;
