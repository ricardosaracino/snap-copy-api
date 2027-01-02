# Snap Copy API Privacy Policy

Last updated: 2027-01-02

You can use Snap Copy to share files by link or QR code without creating an account.
Keep both private. Anyone who receives a link or QR code can pass it on.

## Files and sharing <!-- #files -->

Standard Copy works without end-to-end encryption. Snap Copy can read your files and
filenames. We store and deliver the originals and generate previews for supported images
and videos. Anyone with the link, QR code or transfer identifier can list, preview and
download the files. File and preview links contain random file identifiers. They also reveal
the transfer identifier, which lets anyone with the link see the list of filenames.

With Secure Copy, your device encrypts each file, its name and any preview before upload.
We store the encrypted files, names and previews along with an encrypted key and the
settings your device needs to unlock it. Anyone with the link can download this data.
They need your transfer key to read the filenames, files and previews.

In both modes, the upload confirmation and shared file list include each file’s stored name,
size, expiry time and available preview links. With Secure Copy, the name stays encrypted.
Snap Copy and anyone with the link can still see the file count, encrypted sizes, expiry times
and which files have previews.

With Reverse Copy, the upload link and QR code include a private write token. Anyone
with the code or link can see download receipts, change burn settings, add, replace or
delete files, delete the transfer or stop receiving while the code is active. Keep it private. Write access lasts up to ten minutes
and ends sooner if you stop receiving. A live connection tells your device when to check
for changes. Those updates omit filenames and file contents. Stopping uploads leaves
published files available until they expire or someone deletes them.

## Storage and deletion <!-- #retention -->

We store files and previews on disk under random file identifiers. A local database records
transfer and file identifiers, sharing mode, a hash of the write token, filenames,
file and preview sizes, creation times and expiry times. It also holds the Reverse Copy
identifier and Secure Copy encryption details when applicable. Secure Copy filenames stay
encrypted in the database.

For sender-created transfers we store hashes of the receipt and recovery tokens. Reverse
Copy keeps its separate receipt credential in memory while receiving is open and has no
recovery token. Single-use event tickets expire within 30 seconds. The Web sender
page address includes a private token in the part after the # sign. Your browser may keep it
in history. Anyone with that address can take control of the transfer and delete files.
Reopening the address replaces all three sender tokens. Secure Copy still requires the original
key to read encrypted files and filenames.

A download claim stores the file ID, token digest and read progress while the file is available.
A recipient app can confirm a download. The receipt retains the file ID, confirmation
time, burn result and a token digest to prevent duplicate confirmations. It contains no
recipient identity, filename or folder path. Receipts expire with the transfer. A receipt
does not establish who viewed or retained a copy.

If the sender enables burn, a confirmed download removes access to that file and its previews.
Web confirms when it asks the browser to download the file, even if the save is later cancelled.
The server deletes the stored copies and retries failed cleanup. Burn cannot erase copies
already held by a recipient.

By default, each file and its previews expire one hour after the upload finishes. Adding files
or changing the retention setting leaves earlier expiry times unchanged. A replacement file gets its own expiry time.

The transfer link has a separate deadline. A successful request using the write token can
renew access, normally for one hour from that request. Failed requests, status checks and
recipient activity leave the deadline unchanged.

While you have sender access, you can delete a file and its previews together. Removing the
last file leaves the link active for files you add later. To disable the link, delete the
entire transfer. Closing the upload page leaves uploaded files on the server.

When a file or transfer expires, Snap Copy stops serving new downloads and previews. Downloads
already in progress can finish. We ask browsers and proxies to avoid caching transfer data.
Recipients can still save copies, which remain on their devices after expiry or deletion.

We check for expired data every minute and retry failed deletions, so files can remain on disk
after access ends. We remove the expired file's database entry after deleting the file and
its previews. We remove the sender access record and Secure Copy encryption details
when we delete the transfer. Automatic cleanup removes expired transfers after removing
their files. Empty Reverse Copy transfers can be removed sooner when uploads close.

We use temporary storage during uploads and discard temporary files when we reject an upload,
including when it exceeds a size limit. We also check for abandoned uploads and expired
transfers when the service starts.

## Security <!-- #security -->

In Secure Copy, your device unlocks the files without sending the transfer key you enter to
Snap Copy. We can’t recover that key. Keep a copy somewhere safe and send it separately from
the link or QR code.

A write token lets you manage files and delete the transfer. We store a one-way hash
of the token and the transfer deadline. Download links and their QR codes omit this token.
Reverse Copy includes it in the private upload code so the phone can send files.
Leaving or refreshing the upload page clears the token from the web app. Anyone who
still has an active upload code can scan it again.

## Support messages <!-- #support -->

When you use the Support form, we send your email address, subject and message through
[Mailtrap](https://mailtrap.io/privacy/) to our support inbox so we can respond. Mailtrap
stores the message and delivery records. File expiry does not delete support correspondence.
Please leave transfer keys, write tokens and upload codes out of support requests.

## Infrastructure and browser data <!-- #providers -->

We use your IP address to limit how often you can create transfers. We use
[Cloudflare](https://www.cloudflare.com/privacypolicy/) to deliver traffic and protect the
service and [DigitalOcean](https://www.digitalocean.com/legal/privacy-policy) to host it.
These providers may process IP addresses, browser details and request times. Cloudflare may
set [security cookies](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/cloudflare-cookies/).

If automatic cleanup fails, Snap Copy logs a general description of the failure and a system
error code when available. These cleanup messages omit file paths, filenames and transfer
identifiers. File expiry does not clear diagnostic logs.

## Contact and updates <!-- #contact -->

For privacy questions or requests concerning your information, email
<support@snapcopy.cc>. Updates to this policy will appear here with a revised date.
