/**
 * Text normalisation for retrieval: callers and the sheet say the same thing many ways
 * ("go carts", "the karts", "karting"; "putt putt", "mini golf"; "bucks night", "stag do").
 * Phrases are mapped to canonical tokens, then stop words are dropped and words lightly stemmed.
 */

/** canonical tokens ← caller phrasings. A phrase may emit several tokens (specific + general). */
const SYNONYMS: [string, string[]][] = [
  // activities
  ['kart', ['kart', 'karts', 'karting', 'gokart', 'gokarts', 'go kart', 'go karts', 'go karting', 'go cart', 'go carts', 'go carting', 'cart', 'carts', 'carting', 'go-kart', 'go-karts', 'go-karting']],
  ['superkart kart', ['super kart', 'super karts', 'superkart', 'superkarts', 'super cart', 'super carts', 'supercars', 'supercar', 'adult karts', 'adult kart', 'big karts']],
  ['sprintkart kart', ['sprint kart', 'sprint karts', 'sprint cart', 'sprint carts', 'sprint cars', 'teen karts', 'junior karts']],
  ['rookiekart kart', ['rookie kart', 'rookie karts', 'rookie cart', 'rookie carts', 'rookie cars', 'rookie track']],
  ['minikart kart', ['mini kart', 'mini karts', 'mini cart', 'mini carts', 'kiddie karts', 'kids karts', 'little karts', 'baby karts']],
  ['twinkart kart', ['twin kart', 'twin karts', 'twin cart', 'twin carts', 'e-twin', 'etwin', 'double kart', 'two seater', '2 seater', 'two seat', 'tandem', 'passenger', 'ride with', 'ride along', 'sit with', 'in the same kart']],
  ['vr', ['vr', 'virtual reality', 'zero latency', 'zerolatency', 'free roam', 'headset', 'headsets', 'virtual']],
  ['farcry vr', ['far cry', 'farcry']],
  ['outbreak vr', ['outbreak', 'mall mayhem']],
  ['haunted vr', ['haunted', 'haunted house']],
  ['undeadarena vr', ['undead arena']],
  ['spacemarine vr', ['space marine', 'space marines', 'warhammer', 'threat lethal', 'avarx', 'avarax']],
  ['singularity vr', ['singularity']],
  ['solraiders vr', ['sol raiders', 'sol raider']],
  ['jumanji vr', ['jumanji']],
  ['lasertag', ['laser tag', 'lasertag', 'laser-tag', 'laserzone', 'laser zone', 'lazer tag', 'lazertag', 'laser tagging', 'laser skirmish', 'laser', 'lasers', 'laserquest', 'laser quest']],
  ['minigolf', ['mini golf', 'minigolf', 'mini-golf', 'putt putt', 'putt-putt', 'puttputt', 'putt', 'putting', 'glow golf', 'golf']],
  ['kingtutt minigolf', ['king tutt', 'king tutts', "king tutt's", 'king tut', 'king tuts', 'tutts']],
  ['arcade', ['arcade', 'arcades', 'arcadia', 'games room', 'game room', 'gaming area', 'amusements', 'arcade games', 'machines', 'machine', 'pinball', 'claw machine', 'claw machines', 'air hockey']],
  ['arcadecard arcade', ['game card', 'games card', 'arcade card', 'arcade cards', 'play card', 'time card', 'time cards', 'timed card', 'money card', 'powercard', 'power card']],
  ['tapper', ['tapper', 'tappers', 'scanner', 'scanners', 'card reader', 'reader']],
  ['academy', ['academy', 'academies', 'lda', 'driver academy', 'driving academy', 'driver development', 'rookie program', 'rookie programme', 'rookie driver', 'senior academy', 'lsa', 'after school program', 'after school racing', 'racing program', 'racing programs', 'racing school', 'driving school', 'driver program', 'driver programs']],
  ['league', ['league', 'leagues', 'race league', 'race leagues', 'race night', 'enduro', 'legends league', 'womens league', "women's league"]],
  // events and groups
  ['party', ['party', 'parties', 'birthday', 'birthdays', 'bday', 'b day', 'birthday party', 'celebration', 'celebrate']],
  ['party child', ['kids party', 'kids parties', "kid's party", 'childrens party', "children's party", 'kids birthday', 'kids birthday party']],
  ['party teen', ['teen party', 'teen parties', 'teenage party', 'teenager party']],
  ['bucks', ['bucks', "buck's", 'bucks party', 'bucks night', 'bucks do', 'buck', 'stag', 'stag do', 'stag party', 'hens', "hen's", 'hens party', 'hens night', 'hens do', 'bachelor', 'bachelor party', 'bachelorette', 'pre wedding', 'groom', 'bride']],
  ['corporate', ['corporate', 'work function', 'work event', 'work party', 'work do', 'work day', 'team building', 'teambuilding', 'team-building', 'team bonding', 'team day', 'staff day', 'staff party', 'staff function', 'office party', 'company', 'colleagues', 'work christmas', 'christmas party', 'end of year party', 'end of year', 'eoy', 'client event', 'clients', 'social club', 'business']],
  ['school', ['school', 'schools', 'excursion', 'excursions', 'incursion', 'students', 'student', 'year level', 'year levels', 'grade']],
  ['schoolholiday', ['school holidays', 'school holiday', 'school hols', 'holidays', 'holiday period', 'holiday program']],
  ['publicholiday', ['public holiday', 'public holidays', 'long weekend']],
  ['publicholiday christmas', ['christmas', 'xmas', 'christmas day', 'christmas eve', 'boxing day']],
  ['publicholiday', ['new years', 'new year', "new year's", 'new years day', 'new years eve', 'nye', 'easter', 'good friday', 'anzac day', 'melbourne cup', 'kings birthday', "king's birthday", 'labour day', 'australia day', 'grand final']],
  // people
  ['child', ['kid', 'kids', 'kiddo', 'kiddies', 'child', 'children', 'childrens', 'son', 'sons', 'daughter', 'daughters', 'boy', 'boys', 'girl', 'girls', 'toddler', 'toddlers', 'little one', 'little ones', 'youngster', 'youngsters', 'nephew', 'niece', 'grandson', 'granddaughter', 'grandkids', 'grandchildren', 'juniors', 'junior']],
  ['teen', ['teen', 'teens', 'teenager', 'teenagers', 'teenage', 'adolescent']],
  ['adult', ['adult', 'adults', 'grown up', 'grown ups', 'grownups', 'over 18', 'over 18s', 'older adults', 'seniors', 'elderly', 'grandparents', 'grandma', 'grandpa', 'nan', 'pop']],
  ['parent', ['parent', 'parents', 'mum', 'mums', 'dad', 'dads', 'mom', 'mother', 'father', 'guardian', 'guardians', 'carer', 'carers']],
  ['sibling', ['sibling', 'siblings', 'brother', 'brothers', 'sister', 'sisters']],
  ['spectator', ['spectator', 'spectators', 'spectate', 'spectating', 'watch', 'watching', 'watched', 'onlooker', 'onlookers', 'viewing', 'not playing', 'not participating', 'non participant', 'non participants', 'non-participant', 'non-participants', 'sit and watch', 'just watch', 'tag along', 'not racing', 'non drivers', 'non-drivers']],
  ['beginner', ['beginner', 'beginners', 'first time', 'first timer', 'first timers', 'first-time', 'never done', 'never played', 'never raced', 'newbie', 'novice', 'inexperienced', 'no experience']],
  ['support', ['support worker', 'support workers', 'aide', 'aides', 'carer support']],
  // eligibility and safety
  ['age', ['age', 'ages', 'aged', 'how old', 'year old', 'years old', 'yr old', 'yrs old', 'yo', 'too young', 'old enough', 'minimum age', 'age limit', 'age requirement', 'age requirements', 'age restriction', 'age restrictions', 'age range']],
  ['height', ['height', 'tall', 'taller', 'short', 'shorter', 'how tall', 'cm', 'centimetres', 'centimeters', 'metre', 'meter', 'height requirement', 'height requirements', 'height restriction', 'height limit']],
  ['weight', ['weight', 'weigh', 'heavy', 'kg', 'kilos', 'kilograms', 'overweight', 'big guy', 'big bloke', 'weight limit']],
  ['pregnant', ['pregnant', 'pregnancy', 'expecting', 'months along', 'weeks along', 'baby on the way', 'with child', 'bub on the way']],
  ['epilepsy', ['epilepsy', 'epileptic', 'seizure', 'seizures', 'fits', 'photosensitive']],
  ['injury', ['injury', 'injuries', 'injured', 'surgery', 'surgeries', 'operation', 'broken', 'fracture', 'fractures', 'fractured', 'cast', 'sprained', 'sprain', 'bad back', 'back pain', 'neck', 'stitches', 'recovering', 'knee', 'shoulder', 'bandage', 'bandages']],
  ['heart', ['heart', 'heart condition', 'heart conditions', 'heart problem', 'heart problems', 'pacemaker', 'blood pressure']],
  ['medical', ['medical', 'condition', 'conditions', 'health', 'doctor']],
  ['wheelchair', ['wheelchair', 'wheelchairs', 'wheel chair', 'mobility scooter', 'walker', 'crutches', 'mobility']],
  ['accessible', ['accessible', 'accessibility', 'access', 'disabled access']],
  ['disability', ['disability', 'disabilities', 'disabled', 'special needs', 'additional needs', 'intellectual disability', 'ndis']],
  ['autism sensory', ['autism', 'autistic', 'asd', 'adhd']],
  ['sensory', ['sensory', 'noise', 'noisy', 'loud', 'lights', 'flashing lights', 'strobe', 'strobes']],
  ['glasses', ['glasses', 'spectacles', 'specs', 'prescription glasses', 'eyewear']],
  ['contacts', ['contacts', 'contact lenses', 'lenses']],
  ['sick', ['motion sickness', 'motion sick', 'nauseous', 'nausea', 'dizzy', 'dizziness', 'sick', 'vomit', 'throw up', 'queasy', 'travel sick', 'car sick']],
  ['scary', ['scary', 'scared', 'scare', 'frightening', 'spooky', 'horror', 'creepy', 'terrifying', 'frightened']],
  ['nervous', ['nervous', 'anxious', 'anxiety', 'worried', 'nerves', 'shy', 'nervy']],
  ['safe', ['safe', 'safety', 'dangerous', 'danger', 'risk', 'risky', 'hurt', 'injure']],
  ['helmet', ['helmet', 'helmets', 'headwear', 'head gear', 'hijab', 'turban', 'religious headwear']],
  ['alcohol', ['alcohol', 'alcoholic', 'drunk', 'intoxicated', 'tipsy', 'beer', 'beers', 'wine', 'booze', 'drinking', 'had a drink', 'had drinks', 'few drinks', 'couple of drinks', 'a drink or two', 'bac', 'breath test', 'breath tested', 'breathalyser', 'breathalyzer', 'breathalysed', 'blood alcohol', 'sober', 'pints', 'schooner', 'schooners', 'stubby']],
  ['briefing', ['briefing', 'safety briefing', 'brief', 'briefed', 'safety talk', 'induction', 'instructions']],
  ['waiver', ['waiver', 'waivers', 'indemnity', 'release form', 'consent form', 'sign a form', 'disclaimer']],
  // weather
  ['rain', ['rain', 'raining', 'rains', 'rainy', 'rained', 'wet', 'wet weather', 'downpour', 'drizzle', 'drizzling', 'pouring', 'bucketing']],
  ['storm', ['storm', 'storms', 'stormy', 'lightning', 'thunder', 'thunderstorm', 'thunderstorms']],
  ['weather', ['weather', 'forecast', 'cold', 'winter', 'freezing', 'hot', 'heat', 'summer']],
  ['suit', ['coveralls', 'coverall', 'suit', 'suits', 'overalls', 'rain suit', 'rain suits', 'wet weather gear', 'poncho', 'raincoat', 'rain jacket']],
  ['waterproof', ['waterproof', 'water proof', 'water resistant', 'water-resistant']],
  // booking and money
  ['book', ['book', 'books', 'booking', 'bookings', 'booked', 'reserve', 'reserved', 'reservation', 'reservations', 'lock in', 'secure a spot', 'pre book', 'pre-book', 'prebook']],
  ['walkin', ['walk in', 'walk ins', 'walk-in', 'walk-ins', 'walkin', 'walkins', 'turn up', 'just turn up', 'rock up', 'show up', 'drop in', 'without booking', 'without a booking', 'no booking', 'just come in']],
  ['cancel', ['cancel', 'cancels', 'cancelled', 'canceled', 'cancellation', 'cancellations', 'cancelling', 'call off', 'pull out']],
  ['reschedule', ['reschedule', 'rescheduling', 'rescheduled', 'change the date', 'change date', 'change the day', 'move the date', 'move my booking', 'move our booking', 'move the booking', 'different date', 'different day', 'another day', 'another date', 'postpone', 'push back', 'bring forward', 'swap days', 'switch days', 'change days']],
  ['refund', ['refund', 'refunds', 'refunded', 'refundable', 'non-refundable', 'nonrefundable', 'money back', 'reimburse', 'reimbursed']],
  ['credit', ['credit', 'credits', 'store credit', 'balance', 'top up', 'topped up', 'load', 'loaded']],
  ['price', ['price', 'prices', 'pricing', 'priced', 'cost', 'costs', 'costing', 'how much', 'fee', 'fees', 'charge', 'charges', 'rate', 'rates', 'dollars', 'expensive', 'cheap', 'cheaper', 'cheapest', 'afford', 'ticket price', 'per person', 'per head', 'a head']],
  ['pay', ['pay', 'paying', 'paid', 'payment', 'payments', 'pay for', 'settle']],
  ['cash', ['cash', 'coins', 'coin', 'cashless']],
  ['cardpayment', ['credit card', 'debit card', 'eftpos', 'visa', 'mastercard', 'amex', 'american express', 'apple pay', 'google pay', 'tap and go', 'paywave', 'bank card']],
  ['deposit', ['deposit', 'deposits', 'down payment', 'upfront']],
  ['invoice', ['invoice', 'invoices', 'invoiced', 'invoicing', 'bill us', 'bill the', 'billed', 'billing', 'accounts payable']],
  ['purchaseorder invoice', ['purchase order', 'purchase orders', 'po number']],
  ['receipt', ['receipt', 'receipts', 'tax invoice', 'proof of purchase']],
  ['voucher', ['voucher', 'vouchers', 'gift card', 'gift cards', 'gift certificate', 'gift certificates', 'giftcard', 'gift voucher', 'gift vouchers']],
  ['deal', ['deal', 'deals', 'special', 'specials', 'promo', 'promos', 'promotion', 'promotions', 'discount', 'discounts', 'discounted', 'offer', 'offers', 'coupon', 'coupons', 'combo', 'combos', 'bundle', 'bundles', 'happy hour', 'double dollars', 'super session', 'unlimited']],
  ['tab', ['bar tab', 'tab', 'tabs', 'drinks tab', 'food tab', 'running tab']],
  ['split', ['split the bill', 'split payment', 'pay separately', 'separate payments', 'split it', 'each pay']],
  // time
  ['open', ['open', 'opens', 'opening', 'opened', 'trading']],
  ['close', ['close', 'closes', 'closing', 'closed', 'shut', 'shuts', 'last entry', 'finish up']],
  ['hours', ['hours', 'opening hours', 'trading hours', 'opening times', 'what time', 'what times', 'times']],
  ['late', ['late', 'running late', 'running behind', 'delayed', 'behind schedule', 'stuck in traffic', 'traffic', 'miss our', 'missed our']],
  ['arrive', ['arrive', 'arrival', 'arriving', 'get there', 'get here', 'check in', 'check-in', 'checkin', 'turn up early', 'be there']],
  ['early', ['early', 'earlier', 'ahead of time', 'beforehand', 'in advance', 'advance']],
  ['duration', ['how long', 'duration', 'how much time', 'minutes long', 'go for', 'goes for', 'last for', 'lasts', 'length of']],
  ['busy', ['busy', 'busier', 'busiest', 'crowded', 'packed', 'quiet', 'quieter', 'quietest', 'crowds', 'crowd', 'queue', 'queues', 'wait time']],
  ['peak', ['peak', 'off peak', 'off-peak', 'offpeak', 'peak times']],
  ['weekend', ['weekend', 'weekends', 'saturday', 'saturdays', 'sunday', 'sundays']],
  ['weekday', ['weekday', 'weekdays', 'midweek', 'mid week', 'mid-week', 'during the week']],
  // food and drink
  ['food', ['food', 'eat', 'eating', 'menu', 'meal', 'meals', 'lunch', 'dinner', 'snack', 'snacks', 'hungry', 'kitchen', 'restaurant', 'cafe', 'café', 'pizza', 'pizzas', 'burger', 'burgers', 'chips', 'hot chips', 'nuggets', 'something to eat', 'grab a bite', 'feed', 'coffee', 'toasties', 'pastries']],
  ['catering', ['catering', 'catered', 'cater', 'caters', 'food package', 'food packages', 'platters', 'platter']],
  ['drink', ['drink', 'drinks', 'beverage', 'beverages', 'soft drink', 'soft drinks', 'softdrink', 'water bottle']],
  ['bar', ['bar', 'bars', 'sports bar', 'sportsbar', 'pub', 'licensed']],
  ['byo', ['byo', 'bring our own', 'bring my own', 'bring your own', 'outside food', 'own food', 'own drinks', 'packed lunch', 'packed lunches', 'bring food', 'bring snacks', 'bring lunch']],
  ['cake', ['cake', 'cakes', 'birthday cake', 'cupcakes', 'cupcake']],
  ['lollybag', ['lolly bag', 'lolly bags', 'lollies', 'goody bag', 'goody bags', 'party bags', 'party bag', 'loot bags', 'loot bag']],
  ['vegan', ['vegan', 'vegans', 'plant based', 'plant-based']],
  ['vegetarian', ['vegetarian', 'vegetarians', 'veggie', 'vego', 'no meat', 'meat free', 'meat-free']],
  ['gluten', ['gluten', 'gluten free', 'gluten-free', 'gf', 'coeliac', 'celiac', 'wheat']],
  ['halal', ['halal']],
  ['allergy', ['allergy', 'allergies', 'allergic', 'anaphylaxis', 'anaphylactic', 'nut', 'nuts', 'peanut', 'peanuts', 'epipen', 'cross contamination', 'cross-contamination']],
  ['dairy', ['dairy', 'lactose', 'dairy free', 'dairy-free']],
  ['dietary', ['dietary', 'diet', 'dietary requirements', 'dietary requirement', 'special diet', 'intolerance', 'intolerances', 'food requirements']],
  // venue
  ['parking', ['parking', 'park', 'car park', 'carpark', 'parked', 'park the car', 'bus parking', 'coach parking']],
  ['location', ['address', 'location', 'located', 'directions', 'whereabouts', 'how do i get there', 'find you', 'which suburb', 'dandenong', 'waterview']],
  ['toilet', ['toilet', 'toilets', 'bathroom', 'bathrooms', 'restroom', 'restrooms', 'loo', 'dunny', 'change room', 'changing room']],
  ['dog', ['dog', 'dogs', 'pet', 'pets', 'puppy', 'assistance dog']],
  ['smoking', ['smoke', 'smoking', 'smoker', 'smokers', 'vape', 'vaping', 'cigarette', 'cigarettes', 'smoking area']],
  ['locker', ['locker', 'lockers', 'storage', 'cloakroom']],
  ['photo', ['photo', 'photos', 'photograph', 'photographs', 'pictures', 'picture', 'pics', 'video', 'videos', 'film', 'filming', 'record', 'recording', 'selfie', 'selfies', 'footage']],
  ['decoration', ['decorations', 'decoration', 'decorate', 'decorating', 'banner', 'banners', 'streamers', 'decor', 'signage', 'branding', 'props']],
  ['balloon decoration', ['balloon', 'balloons']],
  ['invitation', ['invite', 'invites', 'invitation', 'invitations']],
  ['host', ['host', 'hosts', 'hosted', 'party host', 'party hosts']],
  ['marshal', ['marshal', 'marshals', 'game master', 'gamemaster', 'game masters', 'referee']],
  ['exclusive', ['exclusive', 'exclusively', 'private', 'privately', 'to ourselves', 'just us', 'just our group', 'whole place', 'book out', 'book it out', 'hire out', 'buyout', 'buy out']],
  ['hire', ['hire', 'hiring', 'rent', 'rental', 'renting']],
  ['shoes', ['shoes', 'shoe', 'footwear', 'thongs', 'sandals', 'heels', 'high heels', 'boots', 'sneakers', 'runners', 'barefoot', 'closed toe', 'closed-toe', 'enclosed', 'thong', 'crocs', 'slides']],
  ['wear', ['wear', 'wearing', 'clothes', 'clothing', 'outfit', 'outfits', 'dress', 'dresses', 'dressed', 'costume', 'costumes', 'dress up', 'dress-ups']],
  ['phone', ['phone', 'phones', 'mobile phone', 'iphone', 'keys', 'wallet', 'valuables', 'belongings', 'loose items']],
  ['score', ['score', 'scores', 'scoring', 'points', 'results', 'result', 'leaderboard', 'lap times', 'lap time', 'ranking', 'rank', 'winner', 'winners', 'win']],
  ['prize', ['prize', 'prizes', 'plushie', 'plushies', 'plush', 'toys', 'teddy', 'teddies', 'tickets', 'trophy', 'trophies', 'medal', 'medals', 'award', 'awards']],
  ['lap', ['lap', 'laps']],
  // At this venue a race is a go-kart race.
  ['race kart', ['race', 'races', 'racing', 'raced', 'racer', 'racers']],
  ['drive', ['drive', 'driving', 'driver', 'drivers', 'drove']],
  ['play', ['play', 'plays', 'playing', 'played', 'player', 'players', 'have a go', 'give it a go']],
  ['game', ['game', 'games', 'mission', 'missions', 'round', 'rounds']],
  ['track', ['track', 'tracks', 'circuit', 'penrite', 'lakeside', 'race industries']],
  ['speed', ['speed', 'fast', 'faster', 'fastest', 'quick', 'quicker', 'slow', 'slower', 'slowest', 'kmh', 'km/h', 'how fast']],
  ['tyre', ['tyre', 'tyres', 'tire', 'tires', 'grip', 'traction', 'slippery', 'slide', 'sliding', 'drift', 'drifting']],
  ['supervise', ['supervise', 'supervision', 'supervising', 'supervised', 'unsupervised', 'unaccompanied', 'by themselves', 'on their own', 'by himself', 'by herself', 'alone', 'drop off', 'drop them off', 'drop him off', 'drop her off', 'leave them', 'responsible adult']],
  ['teacher school', ['teacher', 'teachers', 'lead teacher', 'staff ratio', 'ratio']],
  ['coach', ['coach', 'coaches', 'coaching', 'instructor', 'instructors', 'trainer', 'trainers']],
  ['enrol', ['enrol', 'enroll', 'enrols', 'enrolment', 'enrollment', 'enrolments', 'sign up', 'signup', 'sign-up', 'register']],
  ['waitlist', ['waitlist', 'wait list', 'waiting list']],
  ['term', ['term', 'terms', 'semester']],
  ['f1', ['f1', 'formula 1', 'formula one', 'motorsport', 'motorsports', 'racing career', 'professional']],
  ['number', ['how many', 'number of', 'numbers', 'headcount', 'head count', 'group size', 'pax']],
  ['minimum', ['minimum', 'min', 'at least', 'fewer than', 'less than']],
  ['maximum', ['maximum', 'max', 'capacity', 'up to', 'most people', 'biggest group', 'largest group']],
  ['group', ['group', 'groups', 'large group', 'big group', 'crew', 'squad', 'gang']],
  ['friend', ['friend', 'friends', 'mates', 'buddies', 'strangers', "people we don't know", 'other people', 'other guests', 'randoms']],
  ['confirm', ['confirmation', 'confirmations', 'confirm', 'confirmed', 'booking confirmation', 'confirmation email']],
  ['email', ['email', 'emails', 'e-mail', 'inbox']],
  ['contact', ['contact', 'get in touch', 'speak to', 'talk to', 'call', 'ring', 'phone number', 'who do i']],
];

const STOP = new Set(
  (
    'a an the and or but if of to in on at for from by with about as into onto over under is are was were be been being am ' +
    'do does did doing done have has had having i im me my mine myself we us our ours you your yours he him his she her it its ' +
    'they them their this that these those there here what which whom whose how why so just also too very really please ' +
    'um uh umm er erm yeah yep yes ok okay hi hello hey thanks thank cheers like would could should can will shall may might ' +
    'must get gets got gonna wanna want wanted wants wondering wonder know tell guys anything something any some then than still ' +
    'even ever much many lot lots bit sort kind thing things one ones let lets see look looking need needs going go goes went come ' +
    'coming bring take make made say said ask asking question quick reckon actually basically maybe probably sure well oh right ' +
    'not no nope dont doesnt didnt cant wont isnt arent im ive id youre theyre thats whats theres hes shes its ' +
    // call-handling small talk
    'mate sorry pardon repeat hang sec second moment sound sounds great good awesome perfect lovely cool brilliant ' +
    'excellent fantastic wonderful bye goodbye alright hmm ah'
  ).split(/\s+/),
);

/** Tokens that come from the synonym table are already canonical and skip stemming. */
const CANONICAL = new Set<string>();
const PHRASES = new Map<string, string[]>();
let MAX_PHRASE = 1;
for (const [canonical, variants] of SYNONYMS) {
  const tokens = canonical.split(' ');
  for (const t of tokens) CANONICAL.add(t);
  for (const v of variants) {
    const words = splitWords(v);
    if (!words.length) continue;
    const key = words.join(' ');
    // Several groups may claim a phrase (e.g. "christmas" in two groups): merge their tokens.
    PHRASES.set(key, [...new Set([...(PHRASES.get(key) ?? []), ...tokens])]);
    MAX_PHRASE = Math.max(MAX_PHRASE, words.length);
  }
}

function splitWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’`]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/\b(can)'?t\b/g, 'can not')
    .replace(/\bwon'?t\b/g, 'will not')
    .replace(/n't\b/g, ' not')
    .replace(/'(re|ll|ve|m|d)\b/g, ' ')
    .replace(/'s\b/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function stem(word: string): string {
  if (CANONICAL.has(word) || /^\d/.test(word) || word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) {
    const base = word.slice(0, -3);
    return /([b-df-hj-np-tv-z])\1$/.test(base) ? base.slice(0, -1) : base;
  }
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (/(ss|us|is)$/.test(word)) return word;
  if (word.endsWith('es') && /(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/** Canonical retrieval tokens for a piece of text (duplicates kept, order kept). */
export function tokenize(text: string): string[] {
  const words = splitWords(text);
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    let matched = false;
    for (let n = Math.min(MAX_PHRASE, words.length - i); n >= 1; n--) {
      const tokens = PHRASES.get(words.slice(i, i + n).join(' '));
      if (tokens) {
        out.push(...tokens);
        i += n;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    const w = words[i++];
    if (!STOP.has(w)) out.push(stem(w));
  }
  return out;
}

/** Whether a token is one of the venue's own terms (kart, vr, parking, voucher...). */
export function isCanonical(token: string): boolean {
  return CANONICAL.has(token);
}

/** Plain lowercase words (for exact phrase checks such as menu item names). */
export function words(text: string): string[] {
  return splitWords(text);
}
