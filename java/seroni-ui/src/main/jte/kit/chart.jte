@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Chart p
!{var title = p.chartTitle(); var plot = p.plot(); var series = p.seriesList();}
<figure class="${cx("fc-chart", p.cls())}" id="${nz(p.id()) == null ? null : id(p.id())}">
@if(!p.hideTitle())<figcaption class="fc-chart-title">${title}</figcaption>@endif
@if(plot.empty())<p class="fc-chart-empty">${Kit.t("kit.chart.empty")}</p>
@else
@if(series.size() > 1)<ul class="fc-chart-legend">
@for(int j = 0; j < series.size(); j++)<li><span class="${"fc-chart-swatch fc-chart-s" + (j + 1)}" aria-hidden="true"></span>${series.get(j).label()}</li>
@endfor
</ul>@endif
<svg class="fc-chart-plot" viewBox="${"0 0 " + plot.w() + " " + plot.h()}" role="img" aria-label="${title}">
@for(var t : plot.ticks())<line class="${t.zero() ? "fc-chart-axis" : "fc-chart-grid"}" x1="${plot.x0()}" x2="${plot.x1()}" y1="${t.y()}" y2="${t.y()}"></line><text class="fc-chart-tick" x="40" y="${t.y()}" text-anchor="end" dominant-baseline="middle">${t.label()}</text>
@endfor
@for(var l : plot.labels())<text class="fc-chart-label" x="${l.x()}" y="${plot.labelY()}" text-anchor="middle">${l.text()}</text>
@endfor
@for(var b : plot.bars())@if(b.d() != null)<path class="${"fc-chart-bar fc-chart-s" + b.series()}" d="${b.d()}"><title>${b.tip()}</title></path>
@else<rect class="${"fc-chart-bar fc-chart-s" + b.series()}" x="${b.x()}" y="${b.y()}" width="${b.w()}" height="${b.h()}"><title>${b.tip()}</title></rect>
@endif
@endfor
@for(var l : plot.lines())@if(l.area() != null)<polygon class="${"fc-chart-area fc-chart-s" + l.series()}" points="${l.area()}"></polygon>@endif
<polyline class="${"fc-chart-line fc-chart-s" + l.series()}" points="${l.points()}"></polyline>
@for(var d : l.dots())<g><circle class="fc-chart-hit" cx="${d.x()}" cy="${d.y()}" r="10"></circle><circle class="${"fc-chart-dot fc-chart-s" + l.series()}" cx="${d.x()}" cy="${d.y()}" r="4"></circle><title>${d.tip()}</title></g>
@endfor
@endfor
</svg>
<details class="fc-chart-data">
<summary>${or(p.dataLabel(), Kit.t("kit.chart.show_data"))}</summary>
<table>
<thead><tr><th scope="col">${or(p.categoryLabel(), Kit.t("kit.chart.category"))}</th>@for(var se : series)<th scope="col">${or(se.label(), Kit.t("kit.chart.value"))}</th>@endfor</tr></thead>
<tbody>
@for(var row : plot.rows())<tr><th scope="row">${row.get(0)}</th>@for(var v : row.subList(1, row.size()))<td>${v}</td>@endfor</tr>
@endfor
</tbody>
</table>
</details>
@endif
</figure>
