// CloudFront runs this before it looks for a file. A path without a file ending is a page of the app,
// and index.html serves all of those. A missing file stays a missing file.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- CloudFront calls it by this name
function handler(event) {
  var request = event.request;
  if (!/\.[A-Za-z0-9]+$/.test(request.uri)) request.uri = '/index.html';
  return request;
}
