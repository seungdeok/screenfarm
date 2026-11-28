# Architecture decision records

An ADR records one decision: what we chose, what we rejected, and why.

[`docs/spec/SPEC.md`](../spec/SPEC.md) is the normative spec. It changes only through an ADR. Write the ADR first, in the same PR as the spec change.

## Rules

- Name files `NNNN-short-title.md`, numbered from `0001` with no gaps. If two branches pick the same number, whichever merges second takes the next free one.
- Accepted ADRs are never edited. To change a decision, write a new ADR and set the old one's status to `Superseded by NNNN`. That status line is the only edit allowed.
- When an open question in the spec gets decided: write the ADR, update the spec, and remove the question from the table.
- ADRs are English only. There is no `.ko.md` for an ADR.

`test/adr.test.ts` checks the numbering and the first line of every ADR.

## Template

```markdown
# ADR NNNN: <decision in one sentence>

- Status: Proposed | Accepted | Superseded by NNNN
- Date: YYYY-MM-DD
- Issue: #N

## Context

What problem we had and what constrained the answer.

## Decision

What we chose. Be specific.

## Rationale

Why this option. List the alternatives we rejected and why.

## Consequences

What gets easier, what gets harder, and what we now have to live with.
```
