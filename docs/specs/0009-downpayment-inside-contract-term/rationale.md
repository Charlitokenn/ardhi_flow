# 0009. Rationale: count the downpayment inside the contract term

## Context

Staff agree a term with a client, such as 12 months, and expect 12 payments. For a downpayment plan the app creates 13, because spec 0005 adds the downpayment before the full set of monthly installments. The schedule then disagrees with the deal, and the difference reaches reminders, statements and balances.

Two related problems sit in the same place. A cash purchase is recorded as flat rate with a term of 1, but falls due a month after the sale. The review step prints one schedule per plot, so a client buying several plots has no single list of what they pay each month.

Schedules must stay stored per plot, because plots can leave a contract one at a time and balances are worked out per plot. One shared function already builds the schedule for both the preview and the save. The scope records that no plot has a rate yet, so nothing can be sold through this flow. That makes now the cheapest time to change the rule.

## Options considered

### Option 1: Change the rule in the shared schedule function

The downpayment takes one of the term's payments. `term_months` stores what staff typed.

**Pros**:
- One change covers preview and storage, with no migration.
- The stored term equals the number of payments.

**Cons**:
- Older downpayment contracts keep the other meaning of `term_months`.

### Option 2: Keep the engine and send it one month less

The sheet asks for 12 and sends 11 for downpayment plans.

**Pros**:
- The server and the shared function do not change.

**Cons**:
- The database, the contracts grid and the statement would all show 11 for a 12 month contract.
- Any other client of the API has to know the trick.

### Option 3: Store the number of payments in its own column

Add a `payment_count` column and keep `term_months` as it is.

**Pros**:
- Old and new contracts can be told apart.

**Cons**:
- Needs a migration on every tenant for a number the installment rows already give.

## Rationale

Option 1 fits because one function already feeds both sides, so preview and storage cannot drift apart. Option 2 hides the same change where statements and grids would show the wrong term. Option 3 costs a migration on every tenant database to store something you can count.

Smaller choices:

| Choice | Picked | Runner up | Why |
|---|---|---|---|
| First installment after the downpayment | One month after the start | Two months after | One payment in each month, with no gap after signing |
| Leftover shillings | Last installment | First installment, or the downpayment | Same as flat rate, and the downpayment stays exactly the agreed percent |
| Cash purchase | Flat rate with a term of 1, due on the start date | A separate Cash plan | No migration, and the form already says so |
| Downpayment with a term of 1 | Refuse, and point to flat rate | Treat it as cash | A 20 percent downpayment and a full payment contradict each other |
| Term 1 check | In the body schema and in the builder | Schema only | The builder must never return a plan that does not add up |
| Combined schedule | Built by the shared function | Summed in the sheet | It can be tested without the screen, and feature 33 can follow the same shape |
| Plot detail in review | One line per plot with its price | Expandable rows | Staff check prices there; the client needs one schedule |
| Old open sheets | Accept | Server compares payment counts | Nothing can be sold yet, so the check would protect nobody today |
