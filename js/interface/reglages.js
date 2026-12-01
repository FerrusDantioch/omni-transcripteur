// ==========================================================
// Section « Réglages » : qualité, moteur de calcul, stockage.
// ==========================================================

import { QUALITES, MOTEURS, VITESSES, THEMES } from "../config.js";
import { formaterTaille } from "../outils/format.js";
import { afficherMessage, cacherMessage } from "./messages.js";
import { demanderConfirmation } from "./fenetres.js";

const $ = (id) => document.getElementById(id);

export function creerReglages({ reglages, surChangement, surChangementTheme, surSupprimerModeles }) {
  const message = $("reglages-message");

  remplirChoix(
    $("choix-theme"),
    "theme",
    Object.entries(THEMES).map(([cle, t]) => ({ valeur: cle, titre: t.nom, description: t.description })),
    reglages.theme,
    (valeur) => surChangementTheme?.(valeur)
  );

  const estMobile =
    navigator.userAgentData?.mobile === true || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || "");

  remplirChoix(
    $("choix-qualite"),
    "qualite",
    Object.entries(QUALITES).map(([cle, q]) => ({
      valeur: cle,
      titre: `${q.nom} — environ ${q.tailleMo} Mo`,
      description: q.description,
    })),
    reglages.qualite,
    (valeur) => {
      if (QUALITES[valeur]?.ordinateurSeulement && estMobile) {
        afficherMessage(
          message,
          "Attention : la qualité « Ultra » est très lourde pour un téléphone et risque de manquer de mémoire. " +
            "Utilise plutôt « Équilibré + » ou « Précis » sur mobile.",
          "erreur"
        );
      } else {
        cacherMessage(message);
      }
      surChangement({ qualite: valeur });
    }
  );

  remplirChoix(
    $("choix-moteur"),
    "moteur",
    Object.entries(MOTEURS).map(([cle, m]) => ({ valeur: cle, titre: m.nom, description: m.description })),
    reglages.moteur,
    (valeur) => surChangement({ moteur: valeur })
  );

  remplirChoix(
    $("choix-vitesse"),
    "vitesse",
    Object.entries(VITESSES).map(([cle, v]) => ({ valeur: cle, titre: v.nom, description: v.description })),
    reglages.vitesse,
    (valeur) => surChangement({ vitesse: valeur })
  );

  const caseDecodageSoigne = $("decodage-soigne");
  if (caseDecodageSoigne) {
    caseDecodageSoigne.checked = Boolean(reglages.decodageSoigne);
    caseDecodageSoigne.addEventListener("change", () =>
      surChangement({ decodageSoigne: caseDecodageSoigne.checked }, { rechargerModele: false })
    );
  }

  $("bouton-supprimer-modeles").addEventListener("click", async () => {
    const ok = await demanderConfirmation({
      titre: "Supprimer les modèles téléchargés ?",
      texte:
        "Il faudra les retélécharger (avec internet) pour transcrire. " +
        "L'historique des transcriptions est conservé.",
      libelleConfirmer: "Supprimer les modèles",
    });
    if (!ok) return;
    await surSupprimerModeles();
    afficherMessage(message, "✓ Modèles supprimés.", "succes");
    afficherStockage();
  });

  // Ouvrir les réglages = mettre à jour l'espace utilisé
  $("reglages").addEventListener("toggle", (e) => {
    if (e.target.open) {
      cacherMessage(message);
      afficherStockage();
    }
  });

  async function afficherStockage() {
    const info = $("stockage-info");
    if (!navigator.storage?.estimate) {
      info.textContent = "L'espace utilisé n'est pas connu sur ce navigateur.";
      return;
    }
    const { usage } = await navigator.storage.estimate();
    const protege = await navigator.storage.persisted?.();
    info.textContent =
      `Espace utilisé par l'application : ${formaterTaille(usage)}.` +
      (protege ? " Tes données sont protégées contre l'effacement automatique." : "");
  }

  return {
    // Grise les choix du modèle pendant un traitement (le thème reste toujours modifiable)
    activer(actif) {
      for (const champ of document.querySelectorAll(
        "#choix-qualite input, #choix-moteur input, #choix-vitesse input, #decodage-soigne, #bouton-supprimer-modeles"
      )) {
        champ.disabled = !actif;
      }
    },
  };
}

// Crée une liste de boutons radio (un seul choix possible)
function remplirChoix(conteneur, nom, options, valeurActuelle, surChoix) {
  for (const option of options) {
    const id = `${nom}-${option.valeur}`;
    const ligne = document.createElement("div");
    ligne.className = "choix";

    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = nom;
    radio.id = id;
    radio.value = option.valeur;
    radio.checked = option.valeur === valeurActuelle;
    radio.addEventListener("change", () => surChoix(option.valeur));

    const etiquette = document.createElement("label");
    etiquette.htmlFor = id;
    const titre = document.createElement("strong");
    titre.textContent = option.titre;
    const description = document.createElement("span");
    description.className = "petit";
    description.textContent = option.description;
    etiquette.append(titre, description);

    ligne.append(radio, etiquette);
    conteneur.append(ligne);
  }
}
