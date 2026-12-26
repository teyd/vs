# Glossary

**Riot ID**: a player's public handle, a name and a tag written `Name#TAG`.

**PUUID**: a permanent player ID. Player pages use it so links survive Riot ID changes.\n\n**Region**: the server area an account plays in: na, eu, ap, kr, br or latam.

**Platform**: PC or console. The account lists the available platforms. Each has its own rank. PC opens first when both are available.

**Rank**: a player's competitive tier, such as Diamond 1. **Peak rank** is the highest one recorded.

**RR** (rank rating): points within a tier, gained or lost per competitive match.

**Act** (season): a ranked period identified by its season UUID. Labels combine the parent episode or year and act number, such as `E9 Act 3` or `V26 Act 5`.

**Mode**: a queue such as Competitive or Swiftplay. Match history filters by one HenrikDev queue ID at a time, such as `hurm` for Team Deathmatch.

**Leaderboard**: the ordered list of the highest-rated players of a region and platform. There is none for console, because the data source only has the PC one.

**Hidden player**: a player who hides their identity in a match or anonymizes their leaderboard entry. Never named or linked.

**ACS**: average combat score, a match score divided by rounds played.

**ADR**: total damage dealt divided by rounds played.

**FB** (first bloods): rounds where the player scored the first enemy kill. Ties use event order.

**2K+** (multikills): rounds with two or more enemy kills by that player, counted once each.

**HS%**: share of a player's hits that were headshots.

**Sample data**: invented players and matches shown when there is no API key.

**Stale data**: a cached answer past its fresh period, shown because it could not be refreshed.

**Upstream budget**: how many requests per minute may be sent to the data source.

**Name history**: past Riot IDs observed in a player's stored matches, grouped into contiguous date-range segments.

**Probe**: one match sampled near the time midpoint of an uncovered >85-day stretch (matching Riot's 90-day rename cooldown) to guarantee full Riot ID coverage before binary-searching boundaries.

**Data gap**: a stretch longer than 85 days with no stored matches inside, where a Riot ID change cannot be ruled out.
