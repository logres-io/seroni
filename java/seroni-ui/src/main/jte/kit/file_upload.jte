@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.FileUpload p
!{var check = p.maxBytes() > 0;}
<div class="${cx("fc-upload", p.cls())}" data-on:dragover__prevent="${Props.FileUpload.OVER_EXPR}" data-on:dragleave="${Props.FileUpload.LEAVE_EXPR}" data-on:drop__prevent="${Props.FileUpload.DROP_EXPR}">
@template.kit.icon(name = "upload", cls = "fc-upload-icon")
<p class="fc-upload-title">${p.titleText()}</p>
@if(nz(p.hint()) != null)<p id="${id(p.id()) + "-hint"}" class="fc-upload-hint">${p.hint()}</p>@endif
<input type="file" id="${id(p.id())}" name="${nz(p.name())}" class="fc-upload-input" accept="${nz(p.accept())}" multiple="${p.multiple()}" required="${p.required()}" disabled="${p.disabled()}" aria-invalid="${p.invalid() ? "true" : null}" aria-describedby="${p.describedByIds()}" data-max-bytes="${check ? Long.toString(p.maxBytes()) : null}" data-too-large="${check ? Kit.t("kit.upload.too_large") : null}" data-on:change="${check ? Props.FileUpload.CHECK_EXPR : null}"$unsafe{attrs(p.attrs())}>
</div>
