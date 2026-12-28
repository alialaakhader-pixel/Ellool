# m360 confidence score — what the numbers actually are

The multi-photo path reports a `topScore` (cross-view agreement) and warns below
0.7. That 0.7 is a coarse filter for clearly wrong results. It is **not** a
validity test, and the six samples below are why.

Measured on the live page (build 30), one object per run:

| object | photos | topScore | warning shown | shape came out right |
|---|---|---|---|---|
| mug (4 angles) | 4 | 0.916 | no | yes |
| vase | 3 | 0.994 | no | yes |
| chair (POÄNG) | 4 | 0.551 | yes | yes (correctly rejected) |
| cardboard box | 3 | 0.955 | no | **no** — came out a tall cylinder |
| jar with lid | 3 | 0.979 | no | partly — generic jar form |
| wide mug | 3 | 0.955 | no | **no** — lumpy body, no handle |

Conclusions to keep in mind before touching the threshold:

- No single threshold separates these. The cardboard box scored 0.955, higher
  than the mug that came out right (0.916). Raising the cutoff above 0.955
  rejects the mug and the vase too.
- The 0.7 gate caught the chair only because the chair was the worst case, not
  because it measures correctness.
- Sample size is **six**. Anything derived from these numbers is an estimate,
  not a measurement. Do not describe it as calibrated.
- Handle detection threshold was 0.06 of body area; the wide mug landed at
  0.059 and lost its handle, so the threshold is now 0.045 — a missing handle on
  a real mug is worse than an extra handle on a wrong object.

Photo-set caveats for these runs: IKEA does not publish multi-angle cutouts for
every product. The jar set was three separate jars cropped from one photo
(near-identical viewpoints), and the box and wide-mug sets were two real angles
plus one crop. The page needs at least three photos ("need at least two side
photos"), so single-angle objects could not be tested at all.
