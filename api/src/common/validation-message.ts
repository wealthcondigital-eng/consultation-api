import { BadRequestException } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

/// Turns `class-validator`'s error tree into one sentence fit to show a user.
///
/// Nest's default flattening prefixes the property path, so a bad account
/// number inside `bankAccount` reaches the phone as
/// `"bankAccount.An account number is 9 to 18 digits."` — the field path leaking
/// into copy the app puts straight in front of a doctor. The messages on the
/// DTOs are already written to be read; they only need to arrive unprefixed.
///
/// The first leaf wins. A form failing three ways is still one thing to fix
/// first, and the app shows a single error.
///
/// *Which* failure, though, is not the order `class-validator` happens to put
/// them in. A field can break several rules at once, and one of them explains
/// the others: `videoFee: '700'` fails `isInt`, `min` **and** `max`, because a
/// string compares false against both bounds. Reporting `max` told a doctor
/// their fee was higher than the platform allows when the real problem was
/// that it was not a number. [constraintRank] puts the explanation first.
export function firstValidationMessage(errors: ValidationError[]): string {
  for (const error of errors) {
    const constraints = error.constraints;
    if (constraints) {
      const message = mostUsefulMessage(constraints);
      if (message) return message;
    }

    // Depth-first: a nested object's own failure is more specific than the
    // `ValidateNested` failure that reported it.
    if (error.children?.length) {
      const nested = firstValidationMessage(error.children);
      if (nested) return nested;
    }
  }

  return 'Please check the details you entered.';
}

/// The constraint worth telling somebody about, out of the several a single
/// field may have failed.
///
/// Type and presence first, because a value of the wrong type or no value at
/// all makes every range and format check fail as a side effect — and the range
/// message then describes a problem the person does not have. Everything
/// unranked keeps its natural order behind the two that are.
function mostUsefulMessage(
  constraints: Record<string, string>,
): string | undefined {
  const ranked = Object.entries(constraints).sort(
    ([a], [b]) => constraintRank(a) - constraintRank(b),
  );

  return ranked.find(([, message]) => Boolean(message))?.[1];
}

/// Lower sorts first.
function constraintRank(name: string): number {
  // "You did not send it" and "that is not a number" outrank "that number is
  // too big", which is what a missing or mistyped value also trips.
  if (name === 'isDefined' || name === 'isNotEmpty') return 0;
  if (name.startsWith('is') || name === 'matches') return 1;

  // Behind the type checks: a missing array also trips `arrayMaxSize`, and
  // "no more than 48 elements" is not what to tell somebody who sent none.
  if (name.startsWith('array')) return 2;

  return 3;
}

export function validationExceptionFactory(
  errors: ValidationError[],
): BadRequestException {
  return new BadRequestException({
    code: 'invalid_request',
    message: firstValidationMessage(errors),
  });
}
