@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Badge p
@param gg.jte.Content body
@if(nz(p.href()) != null)<a href="${url(p.href())}" class="${cx("inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-[var(--fc-radius-tag)] border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap", Classes.badgeVariant(p.variant()), p.cls())}"$unsafe{attrs(p.attrs())}>${body}</a>@else<span class="${cx("inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-[var(--fc-radius-tag)] border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap", Classes.badgeVariant(p.variant()), p.cls())}"$unsafe{attrs(p.attrs())}>${body}</span>@endif
