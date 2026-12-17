@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Markdown p
@param String html
<div class="${cx("fc-markdown", p.cls())}">$unsafe{html}</div>
