// ==========================================================
// Assemblage du texte.
// Whisper renvoie, pour chaque morceau, des « segments » de texte
// avec leur heure de début et de fin. Ce fichier :
//   1. replace ces heures dans le temps de l'audio complet ;
//   2. supprime ce qui a été entendu deux fois (le chevauchement) ;
//   3. retire les phrases « inventées » connues de Whisper ;
//   4. regroupe le tout en phrases, chacune avec son horodatage.
// ==========================================================

// Phrases que Whisper invente parfois sur du silence ou de la musique
// (il les a apprises dans des sous-titres de vidéos).
const PHRASES_INVENTEES = [
  /amara\.org/i,
  /sous-titr(age|es|é).{0,40}(amara|radio-canada|st'? ?\d+|soustitreur)/i,
  /^\s*sous-titr(age|es|é)\s+(par|réalisé|de)\b.{0,60}$/i,
  /^\s*(soustitrage|sous-titrage)\s+st['’]?\s*\d+\s*$/i,
  /^\s*merci d['’]avoir regardé(\s+(cette|la)\s+vidéo)?\s*[.!?…]*\s*$/i,
  /^\s*(n['’]hésitez pas à\s+)?(vous\s+)?abonner(\s+à\s+(la|ma)\s+chaîne)?\s*[.!?…]*\s*$/i,
  /^\s*\[?(musique|music|applaudissements|rires)\]?\s*$/i,
  /^\s*[.…,\-–—!?\s]+$/,
];

/**
 * Replace les segments d'un morceau dans le temps de l'audio complet
 * et retire ceux qui ne font que répéter la fin du morceau précédent.
 * @param {Array<{debut:number|null, fin:number|null, texte:string}>} segmentsBruts
 * @param {{debut:number, fin:number, debutLecture:number}} morceau
 * @param {{texte:string}|undefined} segmentPrecedent dernier segment déjà gardé
 */
export function placerSegments(segmentsBruts, morceau, segmentPrecedent) {
  const resultat = [];
  for (const brut of segmentsBruts) {
    let texte = retirerBoucles((brut.texte || "").trim());
    if (!texte || PHRASES_INVENTEES.some((motif) => motif.test(texte))) continue;

    const debut = morceau.debutLecture + (brut.debut ?? 0);
    const fin = Math.min(
      morceau.fin,
      morceau.debutLecture + (brut.fin ?? morceau.fin - morceau.debutLecture)
    );

    // Segment entièrement dans la zone de chevauchement : déjà transcrit avant
    if (morceau.debutLecture < morceau.debut && fin <= morceau.debut + 0.1) continue;

    // Premier segment gardé : on retire les mots répétés à la jonction
    const precedent = resultat.at(-1) ?? segmentPrecedent;
    if (resultat.length === 0 && precedent) {
      texte = retirerRepetition(precedent.texte, texte);
      if (!texte) continue;
    }

    // Whisper « bégaie » parfois : on ignore un segment identique au précédent
    if (precedent && normaliser(precedent.texte) === normaliser(texte)) continue;

    resultat.push({ debut: Math.max(debut, morceau.debutLecture), fin, texte });
  }
  return resultat;
}

/**
 * Regroupe les segments en phrases complètes (qui finissent par . ! ? …)
 * et découpe les segments qui contiennent plusieurs phrases.
 * L'heure de chaque phrase à l'intérieur d'un segment est estimée
 * d'après la longueur du texte.
 * @returns {Array<{debut:number, fin:number, texte:string}>}
 */
// Si les segments portent un « intervenant », chaque phrase garde le sien.
export function regrouperEnPhrases(segments) {
  // 1) Découper les segments contenant plusieurs phrases
  const morceauxDePhrases = decouperEnPhrases(segments);

  // 2) Recoller les bouts de phrase qui ne se terminent pas par une ponctuation
  //    (sans dépasser 20 s, au cas où le modèle oublie la ponctuation),
  //    et seulement s'ils viennent du même intervenant
  const phrases = [];
  for (const bout of morceauxDePhrases) {
    const derniere = phrases.at(-1);
    const derniereIncomplete = derniere && !/[.!?…]["»”)]?$/.test(derniere.texte);
    const memeVoix = derniere?.intervenant === bout.intervenant;
    if (derniereIncomplete && memeVoix && bout.fin - derniere.debut <= 20) {
      derniere.texte += " " + bout.texte;
      derniere.fin = bout.fin;
      if (bout.chevauchement) derniere.chevauchement = true;
      if (bout.voixSecondaire !== undefined && derniere.voixSecondaire === undefined) {
        derniere.voixSecondaire = bout.voixSecondaire;
      }
    } else {
      phrases.push({ ...bout });
    }
  }
  return phrases;
}

// Abréviations courantes suivies d'un point qui ne terminent pas une phrase
const ABREVIATIONS = /(?:^|[\s(«"'])(?:M|Mr|Mme|Mlle|Dr|Pr|St|Ste|etc|cf|ex|fig|vol|ch|art|av|apr|p|pp|n|no|tel|tél|env|max|min|J\.-C)\.$|(?:^|\s)\d{1,2}\.$/i;

/**
 * Découpe chaque segment en phrases (qui finissent par . ! ? …).
 * L'heure de chaque phrase est estimée d'après la longueur de son texte.
 * Sert aussi à la reconnaissance des intervenants : Whisper met parfois
 * deux personnes dans un même segment ; phrase par phrase, chacune
 * peut retrouver la bonne voix.
 */
export function decouperEnPhrases(segments) {
  const resultat = [];
  for (const segment of segments) {
    const parties = decouperTexteEnPhrases(segment.texte);
    const longueurTotale = parties.reduce((s, p) => s + p.length, 0) || 1;
    let instant = segment.debut;
    for (const partie of parties) {
      const duree = ((segment.fin - segment.debut) * partie.length) / longueurTotale;
      const bout = { debut: instant, fin: instant + duree, texte: partie };
      if (segment.intervenant !== undefined) bout.intervenant = segment.intervenant;
      if (segment.chevauchement) bout.chevauchement = true;
      if (segment.voixSecondaire !== undefined) bout.voixSecondaire = segment.voixSecondaire;
      resultat.push(bout);
      instant += duree;
    }
  }
  return resultat;
}

// Découpe un texte en phrases en évitant de couper sur les abréviations (« M. Dupont »)
// et en gardant les guillemets/parenthèses fermants attachés à leur phrase (y compris « ! »).
function decouperTexteEnPhrases(texte) {
  const brut = texte.split(/(?<=[.!?…](?:\s*["»”)])?)\s+(?!["»”)])/).filter(Boolean);
  const phrases = [];
  for (const morceau of brut) {
    const precedente = phrases.at(-1);
    if (precedente && ABREVIATIONS.test(precedente)) {
      phrases[phrases.length - 1] = `${precedente} ${morceau}`;
    } else {
      phrases.push(morceau);
    }
  }
  return phrases;
}

// Retire du début de « texte » les mots qui terminent déjà « precedent »
// (au moins 2 mots identiques, ou 1 mot long), jusqu'à 8 mots.
function retirerRepetition(precedent, texte) {
  const motsPrecedents = precedent.split(/\s+/);
  const mots = texte.split(/\s+/);
  for (let n = Math.min(8, mots.length, motsPrecedents.length); n >= 1; n--) {
    const fin = motsPrecedents.slice(-n).map(normaliser).join(" ");
    const debut = mots.slice(0, n).map(normaliser).join(" ");
    const assezSur = n >= 2 || debut.length >= 5;
    if (fin && fin === debut && assezSur) return mots.slice(n).join(" ");
  }
  return texte;
}

// Remplace un mot ou un petit groupe de mots répété plus de 3 fois
// d'affilée par une seule occurrence (« bon, bon, bon, bon » → « bon »)
export function retirerBoucles(texte) {
  const mot = "[\\p{L}\\p{N}'’-]+";
  const motif = new RegExp(`(${mot}(?:\\s+${mot}){0,3}?)(?:[\\s,.;:…!?-]+\\1){3,}`, "giu");
  return texte.replace(motif, "$1");
}

// Détecte si Whisper s'est bloqué sur un morceau difficile (boucle, texte anormalement
// répétitif ou débit irréaliste), afin de déclencher une relance ciblée.
export function estSortieSuspecte(texte, duree) {
  if (!texte || !texte.trim()) return false;
  const propre = texte.trim();
  if (retirerBoucles(propre).length < propre.length * 0.85) return true;

  const norm = normaliser(propre);
  const mots = norm ? norm.split(" ") : [];
  if (mots.length >= 12 && new Set(mots).size / mots.length < 0.35) return true;
  if (duree >= 2 && propre.length / duree > 45) return true;
  return false;
}

// Met un texte en minuscules sans ponctuation, pour comparer
function normaliser(texte) {
  return texte
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}
