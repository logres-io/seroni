@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.Markdown p
@param String html
<div class="${cx("fc-markdown", p.cls())}">$unsafe{html}</div>
