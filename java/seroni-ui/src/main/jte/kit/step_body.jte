@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param int i
@param Props.Step s
@param String state
<span class="fc-step-marker" aria-hidden="true">@if(state.equals("complete"))@template.kit.icon(name = "check", cls = "size-4")@else${i + 1}@endif</span><span class="fc-step-text"><span class="fc-step-title">${s.title()}</span>@if(nz(s.description()) != null)<span class="fc-step-description">${s.description()}</span>@endif</span>@if(state.equals("complete"))<span class="fc-sr-only">${Kit.t("kit.stepper.completed")}</span>@endif
