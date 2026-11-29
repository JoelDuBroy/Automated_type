/*
 * First-person senior narration in English and French.
 * Lines are full spoken explanations, not telegraphic status chips.
 */

function frameFreeformFr(text) {
  const t = String(text || "").trim();
  if (!t) return "";
  return `Je note ceci : ${t}`;
}

/**
 * @returns {{ en: string, fr: string }}
 */
function narratePair(event) {
  const type = event.type || "";
  // The main thread of the session — what is being done and why — is told by storyline().
  const told = storyline(event);
  if (told) return told;
  switch (type) {
    case "narrate": {
      const t = event.text || "";
      return { en: t, fr: frameFreeformFr(t) };
    }
    case "job.started": {
      const root = event.root || "the workspace";
      return {
        en: `Okay, I'm in ${root}. Let me read what's already here before I invent anything.`,
        fr: `Bon, je suis dans ${root}. Je vais d'abord lire ce qui est déjà là avant d'inventer quoi que ce soit.`,
      };
    }
    case "demo.notice":
      return {
        en: `Notice: this is a consented automated demo. No human is typing; the typo and the first failed check are scripted.`,
        fr: `Note : c'est une démo automatisée consentie. Aucun humain ne tape ; la faute et le premier échec sont scénarisés.`,
      };
    case "human.input.ready":
      return {
        en: `The real mouse and keyboard path is up on ${event.platform || "this machine"} using ${event.backend || "the native backend"}. I'll move the cursor myself instead of jumping around invisibly.`,
        fr: `La souris et le clavier réels sont prêts sur ${event.platform || "cette machine"} via ${event.backend || "le backend natif"}. Je déplacerai le curseur moi-même, sans téléporter le focus.`,
      };
    case "human.input.unavailable":
      return {
        en: `I don't have an OS mouse backend here, so I'll keep editing through the VS Code API and stay focused on the code. ${event.note || ""}`.trim(),
        fr: `Je n'ai pas de backend souris OS ici, donc je continue via l'API VS Code et je reste concentré sur le code. ${event.note || ""}`.trim(),
      };
    case "setup.start":
      return {
        en: `Before I trust any build or test, I need the environment. I'm installing dependencies with: ${event.command}. This is the boring part that saves me from chasing fake code bugs.`,
        fr: `Avant de faire confiance au build ou aux tests, il me faut l'environnement. J'installe les dépendances avec : ${event.command}. C'est la partie ennuyeuse qui m'évite de courir après de faux bugs.`,
      };
    case "setup.end":
      return event.exitCode === 0
        ? {
            en: `Setup finished cleanly for \`${event.command}\`. Dependencies look present, so I can move on to real edits with a straight face.`,
            fr: `L'installation s'est bien terminée pour \`${event.command}\`. Les dépendances semblent là ; je peux passer aux vraies modifications.`,
          }
        : {
            en: `Setup stumbled (exit ${event.exitCode}) on \`${event.command}\`. I'll read that output carefully — if the toolchain itself is missing, code changes won't save us.`,
            fr: `L'installation a trébuché (exit ${event.exitCode}) sur \`${event.command}\`. Je vais lire la sortie avec attention — si la toolchain manque, modifier le code ne suffira pas.`,
          };
    case "setup.skip":
      return {
        en: `I don't see an explicit setup step and nothing obvious to auto-install here, so I'm proceeding with the tools already on this machine.`,
        fr: `Je ne vois ni étape d'install explicite ni auto-install évidente, donc je continue avec les outils déjà présents sur cette machine.`,
      };
    case "setup.recovery":
      return {
        en: `That failure smells like a missing environment, not a logic bug. I'm stopping the guesswork and running dependency setup before I touch the code again.`,
        fr: `Cet échec sent l'environnement manquant, pas un bug de logique. J'arrête les conjectures et je lance l'installation des dépendances avant de retoucher le code.`,
      };
    case "round.start":
      return {
        en: `Round ${event.round} of ${event.maxRounds}. One change at a time — then I'll run it and see what actually breaks.`,
        fr: `Tour ${event.round} sur ${event.maxRounds}. Un changement à la fois — ensuite je lance et je regarde ce qui casse vraiment.`,
      };
    case "plan": {
      if (event.thinking) {
        const t = String(event.thinking);
        return { en: t, fr: frameFreeformFr(t) };
      }
      return {
        en: `I have a ${event.steps || 0}-step plan for round ${event.round}. I'm keeping the blast radius small on purpose.`,
        fr: `J'ai un plan en ${event.steps || 0} étape(s) pour le tour ${event.round}. Je garde volontairement un rayon d'impact réduit.`,
      };
    }
    case "options.applied":
      return {
        en: `I'll type this slowly — roughly ${event.typingDelayMs}ms a key — so I can actually see what I'm doing.`,
        fr: `Je vais taper lentement — environ ${event.typingDelayMs} ms par touche — pour voir vraiment ce que je fais.`,
      };
    case "options.updated": {
      const chunk = Number(event.chunkChars) > 1 ? Number(event.chunkChars) : 0;
      return {
        en: `The operator just changed my speed. From the next keystroke I'm typing at roughly ${event.typingDelayMs}ms a key${chunk ? `, ${chunk} characters per stroke` : ""}.`,
        fr: `L'opérateur vient de changer ma vitesse. Dès la prochaine frappe, je tape à environ ${event.typingDelayMs} ms par touche${chunk ? `, ${chunk} caractères par frappe` : ""}.`,
      };
    }
    case "options.ignored":
      return {
        en: `The job asked me to change ${event.option || "a setting"}, but this machine keeps its own value for that, so I'm ignoring the request. ${event.note || ""}`.trim(),
        fr: `Le job m'a demandé de changer ${event.option || "un réglage"}, mais cette machine garde sa propre valeur ; j'ignore donc la demande. ${event.note || ""}`.trim(),
      };
    case "explore.scan":
      return {
        en: `I'm scanning the tree first — ${event.fileCount || 0} file(s). I need the lay of the land before I type.`,
        fr: `Je parcours d'abord l'arbre — ${event.fileCount || 0} fichier(s). Il me faut la carte avant de taper.`,
      };
    case "file.create.start":
      return {
        en: `I need a new file — ${event.path}. I'll add it from the Explorer, where it belongs in the tree, and then open it.`,
        fr: `Il me faut un nouveau fichier — ${event.path}. Je l'ajoute depuis l'Explorateur, à sa place dans l'arborescence, puis je l'ouvre.`,
      };
    case "file.create.naming":
      if (event.via === "explorer") {
        return {
          en: `New File in the Explorer — I'm typing the name \`${event.name}\` and confirming it with Enter.`,
          fr: `New File dans l'Explorateur — je tape le nom \`${event.name}\` et je valide avec Entrée.`,
        };
      }
      return {
        en: `\`${event.name}\` is in the tree now.`,
        fr: `\`${event.name}\` est dans l'arborescence maintenant.`,
      };
    case "folder.create.naming":
      return {
        en: `The folder \`${event.name}\` doesn't exist yet, so New Folder comes first. I'm typing its name now; the file goes inside it afterwards.`,
        fr: `Le dossier \`${event.name}\` n'existe pas encore, donc New Folder d'abord. Je tape son nom ; le fichier ira dedans ensuite.`,
      };
    case "folder.create.done":
      return {
        en: `\`${event.path}\` is there. Now the next level down.`,
        fr: `\`${event.path}\` est en place. Je passe au niveau suivant.`,
      };
    case "typing.section": {
      const where = event.label ? `\`${event.label}\`` : "";
      if (event.phase === "frame" && !event.depth) {
        return {
          en: `I'm laying out the frame of ${event.path} first — imports, declarations and the signatures, with the bodies still empty. I want the shape of the file to be right before I write any logic; it's much cheaper to change now than after the bodies exist.`,
          fr: `Je pose d'abord l'ossature de ${event.path} — imports, déclarations et signatures, avec les corps encore vides. Je veux que la forme du fichier soit bonne avant d'écrire la logique ; c'est bien moins coûteux à changer maintenant qu'une fois les corps écrits.`,
        };
      }
      if (event.phase === "frame") {
        return {
          en: `Inside ${where || "this block"} I'm doing the same thing one level down: the members and their signatures first, so I can see how they fit together, and the bodies after.`,
          fr: `À l'intérieur de ${where || "ce bloc"}, je fais la même chose un niveau plus bas : d'abord les membres et leurs signatures, pour voir comment ils s'articulent, puis les corps.`,
        };
      }
      return {
        en: `The frame is in place, so now I'm going back into ${where || "the part I left open"} to write its body — ${event.lines} line(s). This is where the actual behaviour goes, so I'm taking the edge cases as I reach them.`,
        fr: `L'ossature est en place ; je reviens donc dans ${where || "la partie laissée ouverte"} pour écrire son corps — ${event.lines} ligne(s). C'est là que se trouve le vrai comportement, donc je traite les cas limites au fur et à mesure.`,
      };
    }
    case "file.create.done":
      return {
        en: `${event.path} is on disk and showing in the Explorer. I'll open it and type into the real buffer.`,
        fr: `${event.path} est sur le disque et visible dans l'Explorateur. Je l'ouvre et je tape dans le vrai buffer.`,
      };
    case "file.create.fallback":
      return {
        en: `Creating ${event.path} through the Explorer hit a snag, so I wrote the file directly and kept going.${event.note ? ` (${event.note})` : ""}`,
        fr: `La création de ${event.path} via l'Explorateur a accroché, donc j'ai écrit le fichier directement et j'ai continué.${event.note ? ` (${event.note})` : ""}`,
      };
    case "file.backup":
      return {
        en: `${event.path} already exists, so before I overwrite it with the seed version I copied the original to ${event.backup}.`,
        fr: `${event.path} existe déjà ; avant de l'écraser avec la version fournie, j'ai copié l'original vers ${event.backup}.`,
      };
    case "file.backup.failed":
      return {
        en: `I couldn't back up ${event.path}, so I'm leaving the original untouched rather than risk losing it.${event.note ? ` (${event.note})` : ""}`,
        fr: `Je n'ai pas pu sauvegarder ${event.path}, donc je laisse l'original intact plutôt que de risquer de le perdre.${event.note ? ` (${event.note})` : ""}`,
      };
    case "file.initial":
      return {
        en: `I've got ${event.path} in place as a starting point.`,
        fr: `J'ai ${event.path} en place comme point de départ.`,
      };
    case "file.open":
      return event.reason
        ? {
            en: `I'm opening ${event.path} now. Reason: ${event.reason}. I want the real buffer in front of me before I type.`,
            fr: `J'ouvre ${event.path} maintenant. Raison : ${event.reason}. Je veux le vrai buffer sous les yeux avant de taper.`,
          }
        : {
            en: `I'm opening ${event.path} so I can edit it the way I would at my own desk.`,
            fr: `J'ouvre ${event.path} pour l'éditer comme je le ferais à mon propre bureau.`,
          };
    case "mouse.decision":
      return {
        en: `I'm pausing about ${event.waitMs}ms before I move — ${event.reason || "just lining up the next action so I don't thrash the cursor"}.`,
        fr: `Je marque une pause d'environ ${event.waitMs} ms avant de bouger — ${event.reason || "je prépare l'action suivante sans agiter le curseur"}.`,
      };
    case "mouse.move":
      if (event.area === "terminal") {
        return {
          en: `I'm moving the cursor down to the terminal${event.reason ? ` because ${event.reason}` : ""}. Commands belong where I can see them run.`,
          fr: `Je déplace le curseur vers le terminal${event.reason ? ` parce que ${event.reason}` : ""}. Les commandes doivent s'exécuter là où je peux les voir.`,
        };
      }
      if (event.area === "explorer") {
        return {
          en: `I'm moving the cursor over to the file tree${event.reason ? ` — ${event.reason}` : ""}. I want to see what's actually in the project.`,
          fr: `Je déplace le curseur vers l'arborescence des fichiers${event.reason ? ` — ${event.reason}` : ""}. Je veux voir ce qu'il y a réellement dans le projet.`,
        };
      }
      return {
        en: `I'm gliding the cursor into the editor${event.path ? ` on ${event.path}` : ""}${event.reason ? ` — ${event.reason}` : ""}.`,
        fr: `Je glisse le curseur dans l'éditeur${event.path ? ` sur ${event.path}` : ""}${event.reason ? ` — ${event.reason}` : ""}.`,
      };
    case "mouse.click":
      if (event.area === "terminal") {
        return {
          en: `I'm clicking the terminal so focus is there and the next command actually lands in the right place.`,
          fr: `Je clique sur le terminal pour y mettre le focus et que la prochaine commande arrive au bon endroit.`,
        };
      }
      if (event.area === "explorer") {
        return event.button === "right"
          ? {
              en: `Right-click in Explorer — I want the New File menu, not a silent API write.`,
              fr: `Clic droit dans l'Explorateur — je veux le menu New File, pas une écriture API silencieuse.`,
            }
          : {
              en: `Clicking Explorer so the folder is selected before I create the file.`,
              fr: `Je clique dans l'Explorateur pour sélectionner le dossier avant de créer le fichier.`,
            };
      }
      return {
        en: `I'm clicking the editor to take focus before I select or type anything.`,
        fr: `Je clique sur l'éditeur pour prendre le focus avant de sélectionner ou de taper.`,
      };
    case "mouse.idle":
      return {
        en: `Still waiting on that. I'm just shifting the cursor around the ${event.area || "window"} while it runs.`,
        fr: `J'attends toujours. Je déplace simplement le curseur dans la zone ${event.area === "terminal" ? "du terminal" : event.area === "editor" ? "de l'éditeur" : "de la fenêtre"} pendant que ça tourne.`,
      };
    case "install.start":
      return {
        en: `The machine is missing a tool, so I'm installing it: \`${event.command}\`. No point debugging code that can't even be built here.`,
        fr: `Il manque un outil sur cette machine, donc je l'installe : \`${event.command}\`. Inutile de déboguer du code qu'on ne peut même pas compiler ici.`,
      };
    case "install.end":
      return event.exitCode === 0
        ? {
            en: `\`${event.command}\` finished cleanly. The tool should be on the PATH now; I'll run the failed step again.`,
            fr: `\`${event.command}\` s'est terminé proprement. L'outil devrait être dans le PATH ; je relance l'étape qui avait échoué.`,
          }
        : {
            en: `The install command \`${event.command}\` exited ${event.exitCode}. I'll read why before I try anything else.`,
            fr: `La commande d'installation \`${event.command}\` a quitté avec ${event.exitCode}. Je lis pourquoi avant de tenter autre chose.`,
          };
    case "tools.missing": {
      const tools = (event.tools || []).join(", ") || "a build tool";
      const manual = (event.manual || []).map((m) => `${m.tool}: ${m.hint}`).join(" ");
      const auto = (event.commands || []).length;
      return {
        en: `I read the failure and it isn't my code — this machine doesn't have ${tools}. ${auto ? "I can install that myself from the package manager." : "I can't install that automatically."}${manual ? ` Needs a person: ${manual}` : ""}`,
        fr: `J'ai lu l'échec et ce n'est pas mon code — cette machine n'a pas ${tools}. ${auto ? "Je peux l'installer moi-même via le gestionnaire de paquets." : "Je ne peux pas l'installer automatiquement."}${manual ? ` Intervention humaine requise : ${manual}` : ""}`,
      };
    }
    case "tools.install.blocked":
      return {
        en: `I can't finish that install: sudo wants a password and I don't handle passwords. Someone at this machine needs to run \`${event.command}\` in a terminal, then start the job again.`,
        fr: `Je ne peux pas terminer cette installation : sudo demande un mot de passe et je ne gère pas les mots de passe. Quelqu'un sur cette machine doit lancer \`${event.command}\` dans un terminal, puis relancer le job.`,
      };
    case "tools.install.done": {
      const tools = (event.tools || []).join(", ");
      return event.ok
        ? {
            en: `${tools} is installed. Back to the build — same command as before, now with the tool actually present.`,
            fr: `${tools} est installé. Retour au build — même commande qu'avant, cette fois avec l'outil présent.`,
          }
        : {
            en: `I couldn't get ${tools} installed, so the build will keep failing for the same reason until that's sorted out on this machine.`,
            fr: `Je n'ai pas réussi à installer ${tools} ; le build continuera donc d'échouer pour la même raison tant que ce n'est pas réglé sur cette machine.`,
          };
    }
    case "mouse.scroll":
      if (event.area === "terminal") {
        return Number(event.clicks) < 0
          ? {
              en: `I'm scrolling back up through the terminal output to ${event.reason || "read what happened"}. The first error is usually the real one.`,
              fr: `Je remonte dans la sortie du terminal pour lire ce qui s'est passé. La première erreur est en général la vraie.`,
            }
          : {
              en: `Got it. Scrolling back down to the prompt.`,
              fr: `Compris. Je redescends vers l'invite.`,
            };
      }
      return {
        en: `I'm scrolling ${event.path || "the buffer"} toward the target lines — about ${event.clicks} wheel tick(s) — so I'm not editing blind.`,
        fr: `Je fais défiler ${event.path || "le fichier"} vers les lignes cibles — environ ${event.clicks} cran(s) de molette — pour ne pas éditer à l'aveugle.`,
      };
    case "typing.delete":
      return {
        en: `I'm clearing ${event.lines} line(s) in ${event.path} first. Better to delete the stale range visibly than to paste over confusion.`,
        fr: `J'efface d'abord ${event.lines} ligne(s) dans ${event.path}. Mieux vaut supprimer la zone périmée clairement que de coller par-dessus la confusion.`,
      };
    case "typing.progress":
      return {
        en: `I'm still typing into ${event.path}. That's another ${event.chars} character(s) in — I'm keeping the rhythm deliberate, not dumping a whole file at once.`,
        fr: `Je continue de taper dans ${event.path}. Encore ${event.chars} caractère(s) — je garde un rythme volontaire, sans déverser tout un fichier d'un coup.`,
      };
    case "typing.typo":
      return {
        en: `Hold on — I mistyped in ${event.path}. I hit "${event.wrong}" when I meant "${event.correct}". I'll catch it right here instead of leaving a landmine.`,
        fr: `Attendez — j'ai fait une faute dans ${event.path}. J'ai tapé « ${event.wrong} » au lieu de « ${event.correct} ». Je corrige tout de suite plutôt que de laisser une mine.`,
      };
    case "typing.typo.fixed":
      return {
        en: `Fixed. "${event.correct}" is in place in ${event.path}. Continuing from where I left off.`,
        fr: `Corrigé. « ${event.correct} » est en place dans ${event.path}. Je reprends là où j'en étais.`,
      };
    case "typing.undo":
      return {
        en: `I'm hitting Ctrl+Z (×${event.count}) on ${event.path}. That last cut was the wrong direction; I'd rather rewind than layer more mistakes.`,
        fr: `Je fais Ctrl+Z (×${event.count}) sur ${event.path}. La dernière coupe allait dans la mauvaise direction ; je préfère revenir en arrière plutôt qu'empiler les erreurs.`,
      };
    case "typing.reconciled":
      return {
        en: `Auto-indent nudged my text in ${event.path}. I've quietly reconciled the buffer to the exact intended content (${event.note || "indent drift"}) so what you see typed still matches what I meant.`,
        fr: `L'auto-indentation a décalé mon texte dans ${event.path}. J'ai réconcilié discrètement le buffer avec le contenu exact voulu (${event.note || "décalage d'indentation"}).`,
      };
    case "save":
      return {
        en: `Saving ${event.path} now. I don't want the next build reading a half-written buffer.`,
        fr: `J'enregistre ${event.path} maintenant. Je ne veux pas que le prochain build lise un buffer à moitié écrit.`,
      };
    case "build.start":
      return {
        en: `Running \`${event.command}\`. Let's see if this even loads before I get cocky.`,
        fr: `Je lance \`${event.command}\`. On verra si ça charge avant que je me croie malin.`,
      };
    case "build.end":
      return event.exitCode === 0
        ? {
            en: `Build came back clean for \`${event.command}\`. Good — the project at least compiles or loads. Next I'll put the tests through it.`,
            fr: `Le build est revenu propre pour \`${event.command}\`. Bien — le projet compile ou se charge au moins. Ensuite je passe les tests.`,
          }
        : {
            en: `Build failed with exit ${event.exitCode} on \`${event.command}\`. I'm reading the output now. If this is missing tooling I'll set up the environment; if it's my code I'll rewind and rewrite.`,
            fr: `Le build a échoué avec exit ${event.exitCode} sur \`${event.command}\`. Je lis la sortie. Si c'est un outil manquant j'installe l'environnement ; si c'est mon code, j'annule et je réécris.`,
          };
    case "build.skip":
      return {
        en: `No build command was provided for this job, so I'm skipping build and going straight to whatever verification we do have.`,
        fr: `Aucune commande de build n'a été fournie pour ce job, donc je saute le build et je passe à la vérification disponible.`,
      };
    case "test.start":
      return {
        en: `Okay, \`${event.command}\`. This is the part that tells me if the behavior is real or if I just made it compile.`,
        fr: `Allez, \`${event.command}\`. C'est ça qui me dira si le comportement est vrai ou si j'ai juste fait compiler.`,
      };
    case "test.end":
      return event.exitCode === 0
        ? {
            en: `Tests are green for \`${event.command}\`. That gives me confidence the change actually does what we asked.`,
            fr: `Les tests sont verts pour \`${event.command}\`. Ça me donne confiance que le changement fait vraiment ce qu'on a demandé.`,
          }
        : {
            en: `The run stage missed — \`${event.command}\` exited ${event.exitCode}. I'll inspect the failure. Environment gaps get setup; logic gaps get an undo and a cleaner rewrite.`,
            fr: `Échec à l'exécution — \`${event.command}\` a quitté avec ${event.exitCode}. J'inspecte. Les trous d'environnement passent par l'install ; les trous de logique par un undo et une réécriture plus propre.`,
          };
    case "test.skip":
      return {
        en: `No test command was provided, so I'm not inventing a test runner. I'll rely on the build result and the problem statement.`,
        fr: `Aucune commande de test n'a été fournie, je n'invente pas de runner. Je m'appuie sur le build et l'énoncé.`,
      };
    case "round.failed":
      return {
        en: `Round ${event.round} failed. I'm not shipping that. I'll read the output, undo the bad cut, and try a tighter fix.`,
        fr: `Le tour ${event.round} a échoué. Je ne livre pas ça. Je lis la sortie, j'annule la mauvaise coupe, et je resserre le correctif.`,
      };
    case "problem.updated":
      return {
        en: `The problem brief just changed (${event.chars || "?"} characters). I'll treat that as the new source of truth from the next planning step.${event.preview ? ` Here's the preview I'm holding: ${event.preview}` : ""}`,
        fr: `Le brief vient de changer (${event.chars || "?"} caractères). Ce sera ma nouvelle référence dès la prochaine planification.${event.preview ? ` Aperçu : ${event.preview}` : ""}`,
      };
    case "prompt.steering":
      return {
        en: `I just got a live steer from the operator. I'm dropping whatever I was mid-way through and re-planning against the new instruction immediately.${event.preview ? ` Prompt: ${event.preview}` : ""}`,
        fr: `Je viens de recevoir un pilotage en direct. J'abandonne le travail en cours et je replanifie tout de suite selon la nouvelle instruction.${event.preview ? ` Prompt : ${event.preview}` : ""}`,
      };
    case "prompt.applied":
      return {
        en: `I'm applying the operator's prompt now and changing course. No heroics on the old plan — follow the new brief.${event.preview ? ` ${event.preview}` : ""}`,
        fr: `J'applique le prompt de l'opérateur et je change de cap. Pas d'héroïsme sur l'ancien plan — on suit le nouveau brief.${event.preview ? ` ${event.preview}` : ""}`,
      };
    case "job.paused":
      return {
        en: `I've paused here on purpose. Nothing further moves until you resume — I'll pick up from this exact point.`,
        fr: `Je me suis mis en pause volontairement. Rien ne bouge tant que vous ne reprenez pas — je reprendrai exactement ici.`,
      };
    case "job.resumed":
      return {
        en: `Resuming from where I left off. Same buffer, same intent — continuing the work instead of starting over.`,
        fr: `Je reprends là où je me suis arrêté. Même buffer, même intention — je continue le travail sans tout recommencer.`,
      };
    case "job.cancel.requested":
      return {
        en: `Cancel came in. I'll stop at the next safe point rather than ripping the buffer halfway through a keystroke.`,
        fr: `Annulation reçue. Je m'arrête au prochain point sûr plutôt que de déchirer le buffer au milieu d'une frappe.`,
      };
    case "job.done":
      if (event.status === "success") {
        const s = event.summary || "I'm done here. Build and tests are green, and I'm stepping back from the keyboard.";
        return {
          en: s,
          fr: frameFreeformFr(s) || "J'ai terminé. Build et tests sont verts, et je quitte le clavier.",
        };
      }
      {
        const s = event.summary || "I'm stopping here — we never got to a green build and test run within the allowed rounds.";
        return {
          en: s,
          fr: frameFreeformFr(s) || "Je m'arrête ici — nous n'avons pas obtenu un build et des tests verts dans les tours autorisés.",
        };
      }
    case "error":
      return {
        en: `Something broke on my side and I have to surface it: ${event.message}`,
        fr: `Quelque chose a cassé de mon côté et je dois le dire clairement : ${event.message}`,
      };
    default:
      return { en: "", fr: "" };
  }
}

/**
 * The narration that carries the session, written as one continuous account:
 * understand what is there → decide the approach → lay out the code → read it
 * back → run it → interpret the result → correct. Each line says what is being
 * done and the reason for it, and follows from the one before. Events that are
 * only mechanics (a cursor move, a click, a few keystrokes) are not part of it.
 *
 * Returns { en, fr } for the events it covers, or null to leave the event to
 * the general table in narratePair().
 */
function storyline(event) {
  const q = (text) => `\`${text}\``;
  switch (event.type) {
    case "job.started": {
      const root = event.root || "the workspace";
      return {
        en: `I'm in ${root}. Before I write anything I want to know what is already here, so I'll start by reading the project.`,
        fr: `Je suis dans ${root}. Avant d'écrire quoi que ce soit, je veux savoir ce qui existe déjà ; je commence donc par lire le projet.`,
      };
    }
    case "explore.scan":
      return Number(event.fileCount) > 0
        ? {
            en: `I've gone through the ${event.fileCount} file(s) that are here. I want my change to follow the conventions this project already has rather than bring in my own.`,
            fr: `J'ai parcouru les ${event.fileCount} fichier(s) présents. Je veux que ma modification suive les conventions du projet plutôt que d'imposer les miennes.`,
          }
        : {
            en: `The workspace is empty, so the structure is mine to decide. I'll keep it conventional, so anyone who opens it knows where to look.`,
            fr: `L'espace de travail est vide, la structure est donc à moi de décider. Je reste conventionnel, pour que n'importe qui sache où regarder.`,
          };
    case "round.start":
      return Number(event.round) <= 1
        ? {
            en: `First pass. I'll make one coherent change, run it, and let the result tell me what to do next.`,
            fr: `Premier passage. Je fais un changement cohérent, je l'exécute, et je laisse le résultat me dire quoi faire ensuite.`,
          }
        : {
            en: `Pass ${event.round}. I know what failed last time, so this pass is only about that; I'm leaving alone everything that already works.`,
            fr: `Passage ${event.round}. Je sais ce qui a échoué la dernière fois ; ce passage ne concerne que cela, et je ne touche pas à ce qui fonctionne déjà.`,
          };
    case "file.open":
      return event.reason
        ? { en: `Now ${event.path}. ${event.reason}`, fr: `Maintenant ${event.path}. ${frameFreeformFr(event.reason)}` }
        : { en: `Now ${event.path}.`, fr: `Maintenant ${event.path}.` };
    case "setup.start":
      return {
        en: `Before I can trust a build I need the dependencies in place, so I'm installing dependencies first: ${q(event.command)}.`,
        fr: `Avant de pouvoir me fier à un build, il me faut les dépendances ; je les installe donc d'abord : ${q(event.command)}.`,
      };
    case "review.start":
      return {
        en: `Before I run anything I read the code back once, top to bottom. It's the cheapest review there is, and I can already see ${event.count} place(s) in ${event.path} where my fingers got ahead of me.`,
        fr: `Avant d'exécuter quoi que ce soit, je relis le code une fois, de haut en bas. C'est la relecture la moins chère qui soit, et je vois déjà ${event.count} endroit(s) dans ${event.path} où mes doigts sont allés trop vite.`,
      };
    case "review.fix":
      return {
        en: `Line ${event.line}: I typed "${event.wrong}" where I meant "${event.right}". Fixing it.`,
        fr: `Ligne ${event.line} : j'ai tapé « ${event.wrong} » au lieu de « ${event.right} ». Je corrige.`,
      };
    case "review.done":
      return {
        en: `${event.path} reads correctly now. Those were ${event.count} typo(s) the build would otherwise have handed back to me one at a time.`,
        fr: `${event.path} se lit correctement maintenant. C'étaient ${event.count} faute(s) de frappe que le build m'aurait renvoyées une par une.`,
      };
    case "build.start":
      return {
        en: `The code is written and read back, so I'm running the build: ${q(event.command)}. I want to know it compiles before I draw any conclusion from the tests.`,
        fr: `Le code est écrit et relu, je lance donc le build : ${q(event.command)}. Je veux savoir qu'il compile avant de tirer la moindre conclusion des tests.`,
      };
    case "build.end":
      return event.exitCode === 0
        ? {
            en: `The build is clean. That only tells me the code is well-formed; whether it is right is the tests' job.`,
            fr: `Le build est propre. Cela me dit seulement que le code est bien formé ; savoir s'il est juste, c'est le rôle des tests.`,
          }
        : {
            en: `The build exited with ${event.exitCode}. I'll read the first error, not the last: the later ones are usually consequences of it.`,
            fr: `Le build s'est terminé avec le code ${event.exitCode}. Je lis la première erreur, pas la dernière : les suivantes en sont généralement des conséquences.`,
          };
    case "test.start":
      return {
        en: `Now the tests: ${q(event.command)}. They encode the behaviour we agreed on, so this is the result that matters.`,
        fr: `Maintenant les tests : ${q(event.command)}. Ils décrivent le comportement convenu ; c'est donc ce résultat qui compte.`,
      };
    case "test.end":
      return event.exitCode === 0
        ? {
            en: `The tests pass. Together with a clean build, that's enough for me to say this does what was asked.`,
            fr: `Les tests passent. Avec un build propre, cela me suffit pour dire que le code fait ce qui était demandé.`,
          }
        : {
            en: `The tests exited with ${event.exitCode}. That's useful: it tells me exactly which expectation I got wrong, so I'll read it before I change anything.`,
            fr: `Les tests se sont terminés avec le code ${event.exitCode}. C'est utile : cela me dit exactement quelle attente j'ai manquée ; je lis donc avant de modifier quoi que ce soit.`,
          };
    case "round.failed":
      return {
        en: `That pass didn't hold up, so I won't build on it. I'll take what the failure told me, correct that one thing, and run it again.`,
        fr: `Ce passage n'a pas tenu, je ne construis donc pas dessus. Je prends ce que l'échec m'a appris, je corrige ce point précis, et je relance.`,
      };
    case "typing.typo":
      return {
        en: `Typo: I hit "${event.wrong}" where I meant "${event.correct}". I'll fix it now, before it turns into a confusing error later.`,
        fr: `Faute de frappe : j'ai tapé « ${event.wrong} » au lieu de « ${event.correct} ». Je corrige tout de suite, avant que cela ne devienne une erreur déroutante.`,
      };
    case "typing.typo.fixed":
      return { en: `Corrected. Carrying on from where I was.`, fr: `Corrigé. Je reprends où j'en étais.` };
    case "file.create.retry":
      return {
        en: `That name came out as ${q(event.typedAs || "something else")} instead of ${q(event.name)} — the keyboard was in the wrong case. I've removed it and I'm typing the name again.`,
        fr: `Ce nom est sorti sous la forme ${q(event.typedAs || "autre chose")} au lieu de ${q(event.name)} — le clavier n'était pas dans la bonne casse. Je l'ai supprimé et je retape le nom.`,
      };
    case "question.received":
      return {
        en: `Good question. Let me look at the code before I answer, so I'm telling you what it does and not what I remember.`,
        fr: `Bonne question. Je regarde le code avant de répondre, pour vous dire ce qu'il fait et non ce dont je me souviens.`,
      };
    case "answer": {
      const text = String(event.text || "");
      return { en: text, fr: frameFreeformFr(text) };
    }
    case "answer.highlight": {
      const lines = event.startLine === event.endLine ? `line ${event.startLine}` : `lines ${event.startLine} to ${event.endLine}`;
      const lignes = event.startLine === event.endLine ? `ligne ${event.startLine}` : `lignes ${event.startLine} à ${event.endLine}`;
      const note = event.note ? ` ${event.note}` : "";
      return event.source === "requirement"
        ? {
            en: `This is the part the new requirement touches: ${event.path}, ${lines}.${note}`,
            fr: `Voici la partie concernée par la nouvelle exigence : ${event.path}, ${lignes}.${note ? ` ${frameFreeformFr(event.note)}` : ""}`,
          }
        : {
            en: `Look at ${event.path}, ${lines} — I've highlighted them.${note}`,
            fr: `Regardez ${event.path}, ${lignes} — je les ai surlignées.${note ? ` ${frameFreeformFr(event.note)}` : ""}`,
          };
    }
    case "answer.failed":
      return {
        en: `I couldn't answer that just now: ${event.message}`,
        fr: `Je n'ai pas pu répondre à l'instant : ${event.message}`,
      };
    default:
      return null;
  }
}

function narrateFromEvent(event) {
  return narratePair(event).en;
}

module.exports = { narratePair, narrateFromEvent };
