@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.SearchSelect p
@if(!p.embedded())<div id="${id(p.id()) + "-field"}" class="${cx("fc-form-field", p.cls())}">@endif
<span id="${p.id() + "-label"}" class="${p.labelClass()}">${p.label()}</span>
<details class="${p.detailsClass()}"$unsafe{attrs(p.detailsAttributes())}>
<summary class="fc-select fc-multiselect-trigger" aria-labelledby="${p.id() + "-label " + p.id() + "-summary"}"$unsafe{attrs(p.summaryAttributes())}><span id="${p.id() + "-summary"}" class="fc-multiselect-summary">${p.summary()}</span></summary>
<div class="fc-multiselect-panel"$unsafe{attrs(java.util.Map.<String, Object>of("data-signals:" + signalAttr(p.signal()), "''"))}>
<input type="search" class="fc-input fc-multiselect-search" placeholder="${Kit.t("kit.search_select.search")}" aria-label="${Kit.t("kit.search_select.search_for", "label", p.label() == null ? "" : p.label())}" autocomplete="off"$unsafe{attrs(java.util.Map.<String, Object>of("data-bind:" + signalAttr(p.signal()), true))}>
@if(p.form())
<div id="${p.id() + "-options"}" class="fc-multiselect-options" role="radiogroup" aria-labelledby="${p.id() + "-label"}">
@if(p.showNone())<label class="fc-multiselect-option"><input type="radio" class="fc-multiselect-radio" name="${p.name()}" value="" checked="${!p.hasSelected()}" disabled="${p.disabled()}"$unsafe{attrs(p.optionAttrs())}><span>${p.placeholder()}</span></label>@endif
@if(p.opts().isEmpty())<p class="fc-multiselect-empty">${or(p.emptyText(), Kit.t("kit.search_select.no_options"))}</p>@endif
@for(var o : p.opts())<label class="fc-multiselect-option"$unsafe{attrs(p.optionLabelAttributes(o))}><input type="radio" class="fc-multiselect-radio" name="${p.name()}" value="${o.value()}" checked="${o.value().equals(p.selected())}" required="${p.required()}" disabled="${p.disabled()}"$unsafe{attrs(p.optionAttrs())}><span>${o.label()}</span></label>
@endfor
@if(!p.opts().isEmpty())<p class="fc-multiselect-empty" style="display: none" data-show="${p.emptyExpr()}">${Kit.t("kit.search_select.no_matches")}</p>@endif
</div>
@else
<div id="${p.id() + "-options"}" class="fc-multiselect-options" role="listbox" aria-labelledby="${p.id() + "-label"}">
@if(p.opts().isEmpty())<p class="fc-multiselect-empty">${or(p.emptyText(), Kit.t("kit.search_select.no_options"))}</p>@endif
@for(var o : p.opts())<a class="fc-multiselect-option" role="option" href="${url(p.href().apply(o.value()))}" aria-selected="${o.value().equals(p.selected()) ? "true" : "false"}"$unsafe{attrs(p.optionAttributes(o))}>${o.label()}</a>
@endfor
@if(!p.opts().isEmpty())<p class="fc-multiselect-empty" style="display: none" data-show="${p.emptyExpr()}">${Kit.t("kit.search_select.no_matches")}</p>@endif
</div>
@endif
</div>
</details>
@if(!p.embedded())</div>@endif
