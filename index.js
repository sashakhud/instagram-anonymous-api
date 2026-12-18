'use strict';

/**
 * Anonymous Instagram research library.
 *
 *   const { Instagram, Api } = require('./');
 *   const api = new Api(new Instagram());
 *   const profile = await api.profile('<username>');
 */

module.exports = {
  ...require('./src/instagram'),
  ...require('./src/api'),
  ...require('./src/transport'),
};
