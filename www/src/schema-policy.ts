import { z } from 'zod';

// Configure validation before any schema is built. The web and installed clients forbid dynamic code.
z.config({ jitless: true });
