import { csvFilename } from './report-values.js';

/* Fetch one of the admin CSV exports through the session and save it.
   Shared by the workspace sidebar so the export menu has one implementation. */
export async function exportReport(report, days) {
  const response = await fetch(`/api/v1/admin/exports/${report}.csv?days=${days}`, {
    credentials: 'same-origin', headers: { 'X-Requested-With': 'moil' }, cache: 'no-store',
  });
  if (!response.ok) throw new Error('The export could not be generated.');
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = csvFilename(report, days);
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
