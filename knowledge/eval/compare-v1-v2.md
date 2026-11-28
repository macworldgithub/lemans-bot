# Answer quality: old knowledge base (v1) vs new (v2)

Run on 2026-11-28 with `gpt-4.1-mini` answering (the cascade model) and `gpt-4.1` grading.

**Method.** 162 caller questions, every fifth line of `queries.jsonl` (written independently of
the knowledge base, in callers' own words). Both versions answer the same question at the same simulated time
(Saturday 28 November 2026, 1:30pm). v1 is the previous prompt with all the CSV sheets pasted in; v2 is the
current prompt with the fact card plus the knowledge note for that question. The judge compares each reply
with **LeMans's own answer** to the question (from the client's sheet, after the row realignment) and scores
it 2 (gives the client's key facts), 1 (partly, or vague but not wrong) or 0 (wrong, contradicts the client,
or only deflects to the website or team).

| | v1 (CSV in prompt) | v2 (new) |
|---|---|---|
| Gives LeMans's answer (score 2) | 26.5% | 94.4% |
| Average score (0–2) | 1.08 | 1.94 |
| Specific (concrete facts, not just "check the website") | 88.9% | 100.0% |
| Contradicts LeMans's answer | 28.4% | 1.2% |
| Generic deflection (no facts) | 5.6% | 0.0% |

v2 scored higher on 113 questions and lower on 3.

## By topic (share of replies that give LeMans's answer)

| Topic | Questions | v1 | v2 |
|---|---|---|---|
| Arcadia arcade | 10 | 30% | 100% |
| Bookings | 4 | 25% | 100% |
| Bucks parties | 8 | 25% | 88% |
| Corporate events | 14 | 7% | 86% |
| Driver academy and race leagues | 15 | 7% | 100% |
| Food and drinks | 6 | 33% | 67% |
| General venue | 7 | 29% | 100% |
| Gift vouchers | 4 | 0% | 75% |
| Go karting | 12 | 25% | 92% |
| Kids parties | 15 | 20% | 93% |
| Laser tag | 14 | 50% | 93% |
| Mini golf | 10 | 30% | 100% |
| Payments | 5 | 20% | 100% |
| Safety | 5 | 60% | 100% |
| School groups | 8 | 13% | 100% |
| School holidays | 5 | 20% | 100% |
| Weekly deals | 5 | 40% | 100% |
| Zero Latency VR | 15 | 47% | 100% |

## Examples where v1 failed and v2 gave LeMans's answer

**Caller:** "can my five year old sit in the kart with me while I do the driving, like a two seater?"  
**LeMans's answer** (Go karting: Can children ride with an adult?): Yes we have an option of a twin kart. We have two separate twin karts: a petrol twin kart as well as an electric e-twin. The passenger must be over the age of 4 and the driver must be over the age of 18.  
**v1 (old):** At Le Mans Entertainment, our go-karts are single-seaters only, so a five-year-old cannot sit in the kart with you while you drive. For younger kids, we have mini karts designed for children aged 6 to 12 to drive themselves, but no two-seater karts are avai... — *scored 0/2*  
**v2 (new):** Yes, at Le Mans Entertainment we have twin karts that are two-seaters. Your five-year-old can be the passenger as long as they are over four years old, and you as the driver need to be over 18. We have both a petrol twin kart and an electric e-twin available. — *scored 2/2*

**Caller:** "is there anything we need on our feet for mini golf, like can the kids wear crocs?"  
**LeMans's answer** (Mini golf: Do I need special shoes for Mini Golf?): You don't need to wear any sort of special shoes for mini golf as long as you come in comfortable footwear.  
**v1 (old):** For indoor mini golf at Le Mans Entertainment, enclosed shoes are required. Crocs would not be suitable since they are not fully enclosed. If the kids have proper enclosed shoes, that would be perfect for mini golf. Is there anything else you'd like to know? — *scored 0/2*  
**v2 (new):** You don't need any special shoes for mini golf, just comfortable footwear is fine. So kids can wear crocs with no worries. — *scored 2/2*

**Caller:** "the kids will probably get bored halfway, is it OK if we just stop after nine holes?"  
**LeMans's answer** (Mini golf: Can we only play 9 holes?): You can choose to do 9 holes but You'll be paying the standard ticket price that includes 18 holes.  
**v1 (old):** Indoor mini golf at Le Mans is designed with about nine holes, so stopping after that is perfectly fine. The game is flexible, and you can play as many or as few holes as you like. If you want, I can also tell you about other activities like go-karts, laser... — *scored 0/2*  
**v2 (new):** You can choose to play just nine holes of mini golf if you like, but you'll still be paying the standard ticket price, which includes all 18 holes. So you can stop halfway if the kids get bored, no worries. — *scored 2/2*

**Caller:** "can we just show up and do the VR without booking?"  
**LeMans's answer** (Zero Latency VR: Do you accept walk ins?): Yes! If there are reservation slots available, we do accept walk-ins. Please note, that during peak periods it may be difficult to walk in. We recommend booking in advance where possible!  
**v1 (old):** Casual sessions for Zero Latency VR, like go-karts, laser tag, and mini golf, must be booked online at lemansgokarts.com.au. You can't just turn up without a booking. Would you like me to send you the booking link? — *scored 0/2*  
**v2 (new):** Yes, we do accept walk-ins for Zero Latency VR if there are reservation slots available. Just keep in mind that during peak times it might be tricky to get a spot without booking. It's best to book ahead if you can to guarantee your time. — *scored 2/2*

**Caller:** "what's undead arena, is that a game show sort of thing?"  
**LeMans's answer** (Zero Latency VR: Tell me about Undead Arena): Set in motion your strategic side in a one-of-a-kind game show setting that will put your natural instincts to the test. You'll barely have time to blink as you try to think your way through the hordes of zombies closing in from all directions. It's not all...  
**v1 (old):** Undead Arena isn't something we have listed at Le Mans Entertainment. We offer activities like outdoor go-karts, Zero Latency free-roam VR, laser tag, indoor mini golf, and the Arcadia arcade, plus a restaurant and licensed sports bar. Could you be thinking... — *scored 0/2*  
**v2 (new):** Yes, Undead Arena is set in a one-of-a-kind game show setting that really puts your strategic side to the test. You'll be facing hordes of zombies closing in from all directions, so you'll need to think fast and use your cunning to help your teammates survi... — *scored 2/2*

**Caller:** "are us dads allowed to jump in on the kids' laser tag game?"  
**LeMans's answer** (Laser tag: Can parents join children in Lasertag?): Yes parents can definitely join in. The kids love to do adults versus the kids so I'm sure everyone will have fun.  
**v1 (old):** Hi! Kids laser tag at Le Mans is for players aged 6 and up. Adults can watch and support, but the laser tag games for kids are designed for the younger players. If you want to join in, you might want to check out our regular laser tag sessions, which you ca... — *scored 0/2*  
**v2 (new):** Yes, parents can definitely join in the laser tag games with the kids. The kids love playing adults versus kids, so I'm sure everyone will have a lot of fun together. — *scored 2/2*

**Caller:** "roughly how many people are usually in a laser tag game?"  
**LeMans's answer** (Laser tag: How many players are there going to be in laser tag?): The laser tag arena could have up to 44 people in it. It depends on when you book and if there are other people booked in. There could just be you or other people in the arena.  
**v1 (old):** Laserzone laser tag missions can have up to 20 players per game. If you want to know more about booking or party options with laser tag, just let me know! — *scored 0/2*  
**v2 (new):** The laser tag arena can have up to 44 people in it. It really depends on when you book and if there are other people booked in at the same time. Sometimes it could just be your group or there could be others playing too. — *scored 2/2*

**Caller:** "can you win anything in the games room, like toys?"  
**LeMans's answer** (Arcadia arcade: Does the arcade have prizes?): Yes, we do prizes. Some arcade games have prizes available and some don't.  
**v1 (old):** Hi! Our Arcadia arcade at Le Mans Entertainment is all-ages and open access, but it doesn't have prize redemption games for toys. It's more for fun and playing arcade games. If you're after prizes or toys, those aren't part of the arcade experience here. Ca... — *scored 0/2*  
**v2 (new):** Yes, we do have prizes in the arcade. Some of the arcade games give prizes, including toys, but some games do not. You can win them by playing the machines. — *scored 2/2*

## Examples where v2 scored lower

**Caller:** "is laser tag dangerous at all, can anyone get hurt?"  
**LeMans's answer** (Laser tag: Is laser tag safe?): Yes, laser tag is safe.  
**v1 (old):** Laser tag at Le Mans Entertainment is designed to be safe and fun for players aged 6 and up. The equipment uses harmless infrared beams, so there’s no physical contact or projectiles involved. However, as with any active game, there’s a small chance of mino... — *scored 2/2*  
**v2 (new):** Laser tag is 100% safe as long as everyone follows the safety rules. The lasers from the laser tag guns are completely safe. But if someone breaks the safety rules, there is a chance of injury. — *scored 1/2*

**Caller:** "should we have lunch before our race or wait till after?"  
**LeMans's answer** (Food and drinks: Can we eat before our activities?): This depends on your schedule. For Go Karting, guests should avoid alcohol before racing and allow enough time for check-in and briefing.  
**v1 (old):** Hi! It's really up to you and what you prefer. Just keep in mind that you need to arrive strictly 45 minutes before your scheduled race time for check-in and briefing. That means if you want to eat before racing, you'll want to allow enough time to enjoy yo... — *scored 2/2*  
**v2 (new):** For go karting, it's best to schedule your activities before having food and drinks. Activities like go karting require zero alcohol and a clear head, so you can enjoy your race first and then have lunch or drinks afterwards. If you'd like, I can tell you a... — *scored 1/2*

**Caller:** "If only five kids come, do I still pay for the full ten?"  
**LeMans's answer** (Kids parties: Can I book a party for fewer than the minimum number?): You may be able to attend with fewer guests, but the minimum deposit or minimum charge may still apply depending on the party type.  
**v1 (old):** For kids parties, the minimum charge is for ten guests, so if only five kids come, you will still be billed for the minimum of ten. This is part of the non-refundable deposit policy to secure your booking. If you want, I can connect you to our events team t... — *scored 2/2*  
**v2 (new):** Reducing numbers after paying depends on the booking terms, minimum numbers, notice period, and the type of product you booked. It's best to contact the team as early as possible to discuss your situation. You can email customerservice@lemansgokarts.com.au ... — *scored 1/2*
