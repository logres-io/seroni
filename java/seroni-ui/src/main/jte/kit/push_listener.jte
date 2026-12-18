@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.PushListener p
<fc-push id="${id(p.id())}" hidden data-gateway="${p.gatewayUrl()}" data-topics="${p.topicsText()}" data-ticket-url="${p.ticketPath()}" data-event="${p.eventName()}"$unsafe{attrs(p.refreshAttrs())}></fc-push>