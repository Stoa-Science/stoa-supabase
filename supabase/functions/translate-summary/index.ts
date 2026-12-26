// supabase/functions/translate-summary/index.ts
// Quiet-when-unset Edge Function for caching clearly labeled machine-translated
// plain-language project summaries.

import { createDefaultTranslateSummaryHandler } from './handler.ts';

Deno.serve(createDefaultTranslateSummaryHandler());
