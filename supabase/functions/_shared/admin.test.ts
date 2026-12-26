// supabase/functions/_shared/admin.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { serviceHeaders } from './admin.ts';

Deno.test('serviceHeaders sets apikey, Bearer authorization, and JSON content type', () => {
	assertEquals(serviceHeaders('svc_test_key'), {
		apikey: 'svc_test_key',
		authorization: 'Bearer svc_test_key',
		'content-type': 'application/json'
	});
});
