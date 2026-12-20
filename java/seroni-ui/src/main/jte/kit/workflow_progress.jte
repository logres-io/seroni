@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.WorkflowProgress p
!{var live = p.livePath(); var push = p.pushListener(); var stages = p.stageList(); var wait = nz(p.waitLabel());}<div class="${cx("fc-long-run", p.cls())}" id="${id(p.id())}" data-state="${p.stateAttr()}" role="group" aria-labelledby="${p.titleId()}" data-live-url="${live}" data-init="${p.liveInit()}">@if(push != null)@template.kit.push_listener(p = push)@endif
<div class="fc-long-run-head"><span class="fc-long-run-title" id="${p.titleId()}">${p.titleText()}</span><span role="status">@template.kit.tag(p = new Props.Tag(p.severity(), p.stateText()))</span></div>
@if(!stages.isEmpty())<ol class="flex flex-wrap gap-2">@for(var st : stages)<li>@template.kit.badge(p = new Props.Badge(st.badgeVariant(), null, null, null), body = @`${st.label()}`)</li>@endfor</ol>@endif
@if(wait != null && p.checkedState().equals("WAITING"))<p class="fc-long-run-note">${wait}</p>@endif
@if(p.checkedState().equals("FAILED"))@template.kit.alert(p = new Props.Alert("destructive", null, "circle-x", Kit.t("kit.workflow.failed"), p.errorMessage(), null, null))@endif
</div>
