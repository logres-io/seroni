@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.DateInput p
<input type="date" class="${cx(Classes.INPUT, p.cls())}" id="${nz(p.id())}" name="${nz(p.name())}" value="${nz(p.value())}" min="${nz(p.min())}" max="${nz(p.max())}" required="${p.required()}" disabled="${p.disabled()}" aria-invalid="${p.invalid() ? "true" : null}" aria-describedby="${nz(p.describedBy())}"$unsafe{attrs(p.attrs())}>
