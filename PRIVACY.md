# Privacy Policy

Last updated: 2026-12-21

Snap Copy lets you share files between devices using a link or QR code. This policy explains how
the service handles your information. No account is required.

## Files and sharing <!-- #files -->

With Standard Share, Snap Copy receives file contents, filenames, sizes, and a sharing
identifier. We use this information to store and deliver your files and generate previews for
supported images and videos. Anyone with the link, QR code or sharing identifier can see the
file list and previews and download the files.

With Secure Share, your browser encrypts each filename, file and supported
image preview before upload. Snap Copy receives the encrypted files, their encrypted names
and the information the browser uses to unlock the transfer with your key. The service can
see file counts, encrypted sizes, which files have previews and when requests arrive.

In both modes, Snap Copy uses your network address to limit how often you can create
transfers. If a file is too large, your browser may finish sending it before showing the
error. The API discards the remaining data and removes the temporary upload.

## Storage and deletion <!-- #retention -->

Each file and its previews are available for up to one hour after the upload finishes.
Adding files does not extend the availability of earlier files. Downloads that have already
started can finish. Keep your own copy of anything you need.

Only a successful sender request can renew access, normally for one hour. Failed requests
and recipient activity leave the deadline unchanged. If storage is full, the existing deadline
may stay in place. Files in both modes keep their individual expiry times.

The API stops serving expired files and transfers in both modes. A cleanup job runs every
minute and retries failed deletions. The API checks for expired transfers and unfinished
uploads when it starts. It keeps the sender access record and any Secure Share encryption
details until it removes the transfer folder.

You can remove uploaded files from your current upload session. Closing the page or browser
leaves uploaded files on the server until they expire or the sender removes them. The API asks
browsers and proxies to avoid caching file lists, previews and downloads. Recipients can still
save copies. Deleting a transfer cannot remove those copies.

## Security <!-- #security -->

The server processes standard files without end-to-end encryption. Keep links and QR codes
private in both modes.

Anyone with a secure link can retrieve the encrypted filenames and data. Your browser uses your transfer
key locally to unlock it. Send the transfer key separately from the link. Save it somewhere
safe. Snap Copy can’t recover your transfer key.

In both modes, the sender’s browser receives a separate token to add, replace or delete
files. The server stores a one-way digest and the expiry time. Leaving or refreshing the
upload page clears the sender token. Links and QR codes omit it.

## Support messages <!-- #support -->

When you use the Support form, we receive your email address, subject, and message so we can
handle your request and reply. Messages are sent through our email provider, Mailtrap. The
file-cleanup schedule does not apply to support correspondence.

## Infrastructure and browser data <!-- #providers -->

Snap Copy uses Cloudflare for traffic delivery and security, DigitalOcean for hosting, and
Mailtrap for support email delivery. These providers process information needed to supply their
services. Infrastructure providers may process connection information, such as IP addresses and
browser details, and use security cookies to deliver and protect the service.

## Contact and updates <!-- #contact -->

For privacy questions or requests concerning your information, email
<support@snapcopy.cc>. Updates to this policy will appear here with a revised date.
