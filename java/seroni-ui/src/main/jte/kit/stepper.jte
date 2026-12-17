@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Stepper p
!{var steps = p.stepList(); var current = p.currentIndex();}
<ol class="${p.classes()}" aria-label="${nz(p.label())}">
@for(int i = 0; i < steps.size(); i++)!{var s = steps.get(i); var state = p.state(i, current);}
<li class="fc-step" data-state="${state}" aria-current="${state.equals("current") ? "step" : null}">@if(state.equals("complete") && nz(s.href()) != null)<a class="fc-step-body" href="${url(s.href())}">@template.kit.step_body(i = i, s = s, state = state)</a>@else<span class="fc-step-body">@template.kit.step_body(i = i, s = s, state = state)</span>@endif</li>
@endfor
</ol>
