@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Document p
@param gg.jte.Content body
<!DOCTYPE html>
<html lang="${or(p.lang(), Kit.locale())}"$unsafe{attrs(p.htmlAttrs())}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title()}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${p.cssUrl()}">
@for(var s : p.stylesheets())<link rel="stylesheet" href="${s}">
@endfor
<script type="module" src="${p.jsUrl()}"></script>
@for(var s : p.scripts())<script type="module" src="${s}"></script>
@endfor
</head>
<body data-on:datastar-fetch="${p.sessionExpiredExpr()}">
${body}
</body>
</html>
