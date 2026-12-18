@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.LongRun p
!{var live = p.livePath(); var push = p.pushListener(); var cancel = p.cancelPath(); var result = p.resultLink(); var count = p.countText();}<div class="${cx("fc-long-run", p.cls())}" id="${id(p.id())}" data-state="${p.stateAttr()}" role="group" aria-labelledby="${p.titleId()}" data-live-url="${live}" data-init="${p.liveInit()}">@if(push != null)@template.kit.push_listener(p = push)@endif
<div class="fc-long-run-head"><span class="fc-long-run-title" id="${p.titleId()}">${p.titleText()}</span><span role="status">@template.kit.tag(p = new Props.Tag(p.severity(), p.stateText()))</span></div>
@if(p.active())@template.kit.progress(p = p.bar())@endif
@if(count != null)<p class="fc-long-run-count">${count}</p>@endif
@if(p.checkedState().equals("RUNNING") && p.retrying())<p class="fc-long-run-note">${Kit.t("kit.long_run.retrying")}</p>@endif
@if(p.active() && p.cancelRequested())<p class="fc-long-run-note">${Kit.t("kit.long_run.stopping")}</p>@endif
@if(p.checkedState().equals("FAILED"))@template.kit.alert(p = new Props.Alert("destructive", null, "circle-x", Kit.t("kit.long_run.failed"), p.errorMessage(), null, null))@endif
@if(result != null || cancel != null)<div class="fc-long-run-actions">@if(result != null)@template.kit.button(p = p.resultButton(), body = @`@if(nz(p.resultName()) != null)${p.resultName()}@else${Kit.t("kit.long_run.download")}@endif`)@endif@if(cancel != null)@template.kit.button(p = p.cancelButton(), body = @`${Kit.t("kit.long_run.cancel")}`)@endif</div>@endif
</div>
