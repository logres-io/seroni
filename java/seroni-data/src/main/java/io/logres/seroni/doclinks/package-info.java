/**
 * Document links (document-links contract): a link in a mail (or an SMS, or a letter) that gives
 * its reader one object-store value without a sign-in, such as an invoice sent to a customer who has
 * no account. The link is {@code {public-base-url}{path}/dl_<TSID>?k=<secret>}: a public id and a
 * 256-bit secret, stored only as its SHA-256. One route, {@code GET {path}/{id}}, rate limited,
 * turns a valid link into a {@code 303} redirect to an object-store read URL made for that request
 * and valid one minute, and every other link into one and the same {@code 404} answer.
 *
 * <p>A link is made in the use case that sends the message carrying it, and its row commits with
 * that message or not at all:
 *
 * <pre>{@code
 * DocumentLink link = links.create(cx, Document.of("invoices", key).downloadAs("invoice-2026-11.pdf"),
 *     "invoice:" + id, LinkOptions.expiresIn(Duration.ofDays(30)));
 * Mail mail = Mail.builder(INVOICE_ISSUED).to(address).subject("Your invoice")
 *     .html(render(invoice, link.url())) // the URL goes into the bodies, nowhere else
 *     .reference("invoice:" + id).build();
 * return link.addTo(Plan.save(invoice, repo, issued)).andStep(mails.mail(cx, mail));
 * }</pre>
 *
 * <p>The table {@code fw_document_links} and its migration are shared byte for byte with the Go
 * framework ({@code go/doclinks}), as are the conformance vectors of the link's text.
 */
@NullMarked
package io.logres.seroni.doclinks;

import org.jspecify.annotations.NullMarked;
