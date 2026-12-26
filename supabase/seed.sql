-- Local and CI databases only. Hosted releases push migrations without seeds,
-- so a new project stays closed until an operator opens it.
select game.set_admission(true);
