@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Sparkline p
!{var s = p.plot();}
@if(s != null)<svg class="${cx("fc-sparkline", p.cls())}" width="${s.w()}" height="${s.h()}" viewBox="${s.viewBox()}" role="${nz(p.label()) != null ? "img" : null}" aria-label="${nz(p.label())}" aria-hidden="${nz(p.label()) == null ? "true" : null}"><polyline class="fc-chart-line fc-chart-s1" points="${s.points()}"></polyline><circle class="fc-chart-dot fc-chart-s1" cx="${s.lastX()}" cy="${s.lastY()}" r="3"></circle></svg>@endif
