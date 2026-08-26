'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { submissionSchema, type SubmissionInput } from '@/lib/validations';
import { createSubmission } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

/**
 * The interactive half of the home page, in its OWN `'use client'` file.
 *
 * This split is the pattern to copy: `app/page.tsx` stays a Server Component so
 * it can read the database and export metadata, and anything with state, an
 * event handler or a form lives down here. Never add `'use client'` to a page
 * that exports `metadata` — that is a hard build error.
 *
 * `router.refresh()` after a successful insert re-runs the server page, so the
 * counter and the recent-submissions list above pick up the new row.
 */
export function ContactForm() {
  const router = useRouter();
  const [status, setStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<SubmissionInput>({
    resolver: zodResolver(submissionSchema),
    defaultValues: { name: '', email: '', message: '' },
  });

  const onSubmit = async (values: SubmissionInput) => {
    setStatus('idle');
    setErrorMsg('');
    const result = await createSubmission(values);
    if (result.ok) {
      setStatus('success');
      reset();
      router.refresh();
    } else {
      setStatus('error');
      setErrorMsg(result.error);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4" noValidate>
      <div className="flex flex-col gap-2">
        <Label htmlFor="name">Name</Label>
        <Input id="name" placeholder="Ada Lovelace" {...register('name')} />
        {errors.name && <p className="text-sm text-red-500">{errors.name.message}</p>}
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" type="email" placeholder="ada@example.com" {...register('email')} />
        {errors.email && <p className="text-sm text-red-500">{errors.email.message}</p>}
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="message">Message</Label>
        <Textarea id="message" placeholder="How can we help?" rows={4} {...register('message')} />
        {errors.message && <p className="text-sm text-red-500">{errors.message.message}</p>}
      </div>

      <Button type="submit" disabled={isSubmitting}>
        {isSubmitting ? 'Sending…' : 'Send message'}
      </Button>

      {status === 'success' && (
        <p className="text-sm text-green-600">Thanks — your message was saved.</p>
      )}
      {status === 'error' && (
        <p className="text-sm text-red-500">
          {errorMsg || 'Something went wrong. Please try again.'}
        </p>
      )}
    </form>
  );
}
