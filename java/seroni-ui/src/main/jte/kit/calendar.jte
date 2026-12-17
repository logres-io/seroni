@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Calendar p
!{var m = p.model(); var form = p.form();}
<div id="${id(p.id())}" class="${cx("fc-calendar", p.cls())}" role="group" aria-labelledby="${id(p.id()) + "-caption"}">
<div class="fc-calendar-header">
@template.kit.calendar_nav(href = p.prevHref(), label = Kit.t("kit.calendar.previous"), icon = "chevron-left", attrs = p.navAttrs())
<span id="${id(p.id()) + "-caption"}" class="fc-calendar-caption" aria-live="polite">${m.caption()}</span>
@template.kit.calendar_nav(href = p.nextHref(), label = Kit.t("kit.calendar.next"), icon = "chevron-right", attrs = p.navAttrs())
</div>
<table class="fc-calendar-grid">
<thead><tr>@for(var h : m.heads())<th scope="col" abbr="${h.longName()}">${h.shortName()}</th>@endfor</tr></thead>
<tbody>
@for(var week : m.weeks())<tr>@for(var d : week)<td>@if(d.day() != 0)@if(form)<label class="${d.classes()}"><input type="radio" class="fc-calendar-radio" name="${p.name()}" value="${d.date()}" checked="${d.selected()}" disabled="${d.disabled() || p.disabled()}" required="${p.required()}"$unsafe{attrs(p.dayAttrs())}>@template.kit.calendar_day(d = d)</label>@elseif(d.disabled())<span class="${d.classes()}" aria-disabled="true">@template.kit.calendar_day(d = d)</span>@else<a class="${d.classes()}" href="${url(p.dayHref(d.date()))}" aria-current="${d.selected() ? "date" : null}"$unsafe{attrs(p.dayAttrs())}>@template.kit.calendar_day(d = d)</a>@endif@endif</td>@endfor</tr>
@endfor
</tbody>
</table>
</div>
