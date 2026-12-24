@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.CommandPalette p
<dialog id="${id(p.id())}" data-preserve-attr="open" class="fc-command" aria-label="${p.labelText()}"$unsafe{attrs(p.dialogAttrs())} data-on:keydown="${Props.CommandPalette.KEY_EXPR}" data-on:click="${Props.CommandPalette.CLICK_EXPR}" data-on:close="${p.closeExpr()}">
<div class="fc-command-panel">
<div class="fc-command-search">@template.kit.icon(name = "search", cls = "size-4")<input type="search" class="fc-command-input" placeholder="${p.placeholderText()}" aria-label="${p.placeholderText()}" autofocus autocomplete="off"$unsafe{attrs(p.bindAttrs())}$unsafe{attrs(p.inputAttrs())}></div>
@template.kit.command_palette_list(p = p)
</div>
</dialog>
