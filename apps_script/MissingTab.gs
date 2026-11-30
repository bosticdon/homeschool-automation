/**
 * Add this to the Google Apps Script project behind the dashboard's WEB_APP_URL
 * (Extensions > Apps Script from the "Homeschool Dashboard" sheet).
 *
 * 1. Paste the getMissingTabResponse_ function below into Code.gs.
 * 2. Add these two lines as the FIRST lines inside your existing doGet(e):
 *
 *      var missing = getMissingTabResponse_(e);
 *      if (missing) return missing;
 *
 * 3. Deploy > Manage deployments > (pencil) Edit > Version: New version > Deploy.
 *    Editing the existing deployment keeps the same /exec URL, so index.html
 *    does not need to change.
 *
 * After that, WEB_APP_URL?tab=missing returns the "Missing" tab that
 * auto_sync.py writes, and the dashboard shows it in the
 * "Missing & Upcoming Work" panel. Without the ?tab parameter the web app
 * behaves exactly as it does today.
 */
function getMissingTabResponse_(e) {
  if (!e || !e.parameter || e.parameter.tab !== 'missing') return null;
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Missing');
  var values = sheet ? sheet.getDataRange().getValues() : [];
  return ContentService
    .createTextOutput(JSON.stringify(values))
    .setMimeType(ContentService.MimeType.JSON);
}
