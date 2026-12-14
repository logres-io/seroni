@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.Calendar.Day d
<span aria-hidden="true">${d.day()}</span><span class="fc-sr-only">${d.name()}</span>@if(d.marked())<span class="fc-calendar-mark" aria-hidden="true"></span>@endif
