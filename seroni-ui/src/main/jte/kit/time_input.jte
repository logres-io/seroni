@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.TimeInput p
<input type="time" class="${cx(Classes.INPUT, p.cls())}" id="${nz(p.id())}" name="${nz(p.name())}" value="${nz(p.value())}" min="${nz(p.min())}" max="${nz(p.max())}" step="${nz(p.step())}" required="${p.required()}" disabled="${p.disabled()}" aria-invalid="${p.invalid() ? "true" : null}" aria-describedby="${nz(p.describedBy())}"$unsafe{attrs(p.attrs())}>
