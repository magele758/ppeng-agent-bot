// Read-only preflight: report every review drift before starting long probes.
import { collectReviewReports, emitReviewedVerificationInputs } from './review-drift-report.mjs';

process.exitCode = emitReviewedVerificationInputs(collectReviewReports());
