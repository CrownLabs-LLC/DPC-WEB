// Hides each upcoming gathering once it has ended, so a passed date never shows
// as "next". Without JavaScript every card stays visible, which is safe because
// the list is edited by hand. Times in data-event-end carry their own offset.
(function () {
  function refresh() {
    var cards = document.querySelectorAll('.next-event[data-event-end]');
    var now = Date.now();
    var shown = 0;
    cards.forEach(function (card) {
      var end = Date.parse(card.getAttribute('data-event-end'));
      var past = !isNaN(end) && end <= now;
      card.hidden = past;
      if (!past) shown += 1;
    });
    var empty = document.querySelector('.upcoming__empty');
    if (empty) empty.hidden = shown > 0;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
  else refresh();
})();
