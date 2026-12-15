@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.TagInput p
!{var name = p.fieldName();}
<div id="${id(p.id())}" class="${cx("fc-tags", p.cls())}" data-max="${pos(p.max())}" data-on:click="${Props.TagInput.CLICK_EXPR}" data-on:keydown="${Props.TagInput.KEY_EXPR}" data-on:change="${p.addExpr()}">
<ul id="${p.id() + "-list"}" class="fc-tags-list">
@for(var v : p.valueList())<li class="fc-tags-item"><span>${v}</span><input type="hidden" name="${name}" value="${v}" disabled="${p.disabled()}"><button type="button" class="fc-tags-remove" aria-label="${Kit.t("kit.tags.remove", "label", v)}" disabled="${p.disabled()}">@template.kit.icon(name = "x", cls = "size-3")</button></li>
@endfor
</ul>
<input type="text" id="${p.id() + "-entry"}" class="fc-tags-entry" name="${name}" placeholder="${nz(p.placeholder())}" autocomplete="off" maxlength="${pos(p.maxLength())}" disabled="${p.disabled()}" aria-invalid="${p.invalid() ? "true" : null}" aria-describedby="${nz(p.describedBy())}"$unsafe{attrs(p.attrs())}>
<ul hidden class="fc-tags-proto"><li class="fc-tags-item"><span></span><input type="hidden" name="${name}" disabled><button type="button" class="fc-tags-remove">@template.kit.icon(name = "x", cls = "size-3")</button></li></ul>
</div>
