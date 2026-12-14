@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.CodeBlock p
@param gg.jte.Content body = null
<pre id="${nz(p.id()) != null ? id(p.id()) : null}" class="${cx("fc-code-block", p.cls())}" tabindex="0" aria-label="${p.label()}"><code>@if(body != null)${body}@endif</code></pre>
