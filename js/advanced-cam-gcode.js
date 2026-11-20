function trashGcode() {
  simstop()
  hideGcodeTimeEstimate()
  if (scene.getObjectByName('gcodeobject')) {
    // console.log("Existing GCODE object: Cleaning up first")
    scene.remove(scene.getObjectByName('gcodeobject'))
    object = false;
  }
  disableSim()
  $('#sendGcodeToMyMachine').prop('disabled', true);;
  $('#gcodesavebtn2').addClass('disabled');
  $('#gcodesavebtn2').removeClass('primary');
  $('#gcodetrashbtn2').addClass('disabled');
  $('#gcodepreviewicon').removeClass('fg-grayBlue').addClass('fg-gray');
  $('#trashicon').removeClass('fg-red').addClass('fg-gray');
}

// Estimated execution time of the generated G-Code, shown under the
// "Generate G-Code" button. The estimate walks the assembled G-Code and sums:
// - G0/G1 move distances divided by the currently active feedrate (F is modal,
//   exactly as the firmware interprets it; rapids fall back to the app's
//   rapid rate of 1000 mm/min when no F has been seen yet)
// - G4 dwell times (P = seconds, S = seconds; P-as-milliseconds dialects will
//   slightly overestimate, which is safe for an estimate)
// G20/G21 inch/mm modes are respected. Arcs (G2/G3) are not emitted by this
// app and are treated as rapids-free no-ops if they ever appear.
function estimateGcodeRuntimeSeconds(gcode) {
  var seconds = 0;
  var x = 0, y = 0, z = 0;
  var feed = 0; // active feedrate in mm/min (modal)
  var unitScale = 1; // mm-mode default; G20 switches to 25.4
  var lines = gcode.split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var semi = line.indexOf(';');
    if (semi > -1) line = line.substring(0, semi);
    line = line.trim().toUpperCase();
    if (!line) continue;

    if (/^G20\b/.test(line)) unitScale = 25.4;
    else if (/^G21\b/.test(line)) unitScale = 1;

    if (/\bG4\b/.test(line)) {
      var pdwell = line.match(/\bP([\d.]+)/);
      var sdwell = line.match(/\bS([\d.]+)/);
      if (pdwell) seconds += parseFloat(pdwell[1]);
      if (sdwell) seconds += parseFloat(sdwell[1]);
      continue;
    }

    var move = line.match(/\bG0*(\d)\b/);
    if (move && (move[1] === '0' || move[1] === '1')) {
      var fword = line.match(/\bF([\d.]+)/);
      if (fword) feed = parseFloat(fword[1]) * unitScale;
      var xw = line.match(/\bX(-?[\d.]+)/);
      var yw = line.match(/\bY(-?[\d.]+)/);
      var zw = line.match(/\bZ(-?[\d.]+)/);
      var nx = xw ? parseFloat(xw[1]) * unitScale : x;
      var ny = yw ? parseFloat(yw[1]) * unitScale : y;
      var nz = zw ? parseFloat(zw[1]) * unitScale : z;
      var dx = nx - x, dy = ny - y, dz = nz - z;
      var dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      var rate = feed > 0 ? feed : 1000; // app default rapid rate
      if (dist > 0 && rate > 0) seconds += (dist / rate) * 60;
      x = nx; y = ny; z = nz;
    }
  }
  return seconds;
}

// Human readable duration, e.g. "1h 12m 07s", "12m 07s", "07s", "4s"
function formatRuntime(seconds) {
  var s = Math.max(0, Math.round(seconds));
  var h = Math.floor(s / 3600); s = s % 3600;
  var m = Math.floor(s / 60); s = s % 60;
  var pad = function(n) { return (n < 10 ? '0' : '') + n; };
  if (h > 0) return h + 'h ' + pad(m) + 'm ' + pad(s) + 's';
  if (m > 0) return m + 'm ' + pad(s) + 's';
  return s + 's';
}

// Recomputes the estimate from the given G-Code text and shows it under the
// Generate G-Code button
function updateGcodeTimeEstimate(gcode) {
  if (!gcode || !gcode.trim()) {
    $('#gcodetimeestimate').hide();
    return;
  }
  var seconds = estimateGcodeRuntimeSeconds(gcode);
  if (seconds <= 0) {
    $('#gcodetimeestimate').hide();
    return;
  }
  $('#gcodetimeestimatevalue').html(formatRuntime(seconds));
  $('#gcodetimeestimate').show();
}

function hideGcodeTimeEstimate() {
  $('#gcodetimeestimate').hide();
}

// XY position where the head ended after the previously generated toolpath's
// G-Code. Used as the reference point when choosing the entry vertex of the
// first closed contour of the next toolpath, so rapid travel between toolpaths
// is minimised. Reset at the start of every G-Code generation run.
var gcodeLastHead = null;

// index of the vertex closest to (x, y). Large contours are sampled with a
// stride so the scan stays cheap on curves made of thousands of tiny segments
function indexOfVertexClosestTo(vertices, x, y) {
  var count = vertices.length - 1; // skip the duplicated "back to start"-point of closed contours
  if (count < 1) count = vertices.length;
  var stride = Math.max(1, Math.floor(count / 512));
  var best = 0;
  var bestD = Infinity;
  for (var i = 0; i < count; i += stride) {
    var dx = vertices[i].x - x;
    var dy = vertices[i].y - y;
    var d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function makeGcode() {
  if (toolpathWorkersBusy()) {
    // console.log('not yet... rescheduling')
    setTimeout(function() {
      makeGcode()
    }, 500);
  } else {
    makeGcodeExec()
  }
}


function makeGcodeExec() {

  if (toolpathsInScene.length > 0) {

    $('#gcodejobs').empty();
    hideGcodeTimeEstimate(); // stale estimate while regenerating

    // Button on Ribbon Menu
    $("#generatetpgcode").html("<i class='fa fa-spinner fa-spin '></i> Generating, please wait");
    $("#generatetpgcode").prop('disabled', true);
    $("#generatetpgcode").removeClass('success');

    $('#gcodesavebtn2').addClass('disabled');
    $('#gcodesavebtn2').removeClass('primary');

    // Button on Window bar above Toolpaths


    setTimeout(function() {
      gcodeLastHead = null; // head-position tracking starts fresh for this generation run
      for (j = 0; j < toolpathsInScene.length; j++) {
        // console.log(toolpathsInScene[j].userData.visible)
        if (toolpathsInScene[j].userData.visible) {

          if (toolpathsInScene[j].userData.camOperation == undefined) {
            console.log(`Toolpath Error: Toolpath-` + j + ` has not been configured! Please configure the toolpath before creating G-Code`)
          } else {
            // todo: Settings params
            var rapidSpeed = 1000;
            var toolon = "";
            var tooloff = "";
            // toolpath settings is applied to the parent Toolpath.  Each child in the "toolpath" is processed with the same settings
            if (toolpathsInScene[j].userData.camOperation.indexOf('Drill') == 0) {
              // for Drilling, feed at Plunge Rate for the entire drill feed
              var Feedrate = toolpathsInScene[j].userData.camPlungerate;
            } else {
              var Feedrate = toolpathsInScene[j].userData.camFeedrate;
            }
            var Plungerate = toolpathsInScene[j].userData.camPlungerate;
            var LaserPower = toolpathsInScene[j].userData.camLaserPower;
            var SpindleRPM = toolpathsInScene[j].userData.camSpindleRpm;
            var ZClearance = toolpathsInScene[j].userData.camZClearance;
            var PlasmaIHS = toolpathsInScene[j].userData.camPlasmaIHS;
            var rampplunge = toolpathsInScene[j].userData.tRampPlunge == "Yes" ? true : false;
            var Passes = toolpathsInScene[j].userData.camPasses;

            if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
              if (toolpathsInScene[j].userData.plotterType == "Z-Axis") {
                toolon = "G0 Z" + toolpathsInScene[j].userData.camPenDownZ + " ; Activate Pen";
                tooloff = "G0 Z" + toolpathsInScene[j].userData.camPenUpZ + " ; Lift Pen";
              } else {
                var penMoveTime = toolpathsInScene[j].userData.camPenTime / 1000;
                toolon = "M3S" + toolpathsInScene[j].userData.camPenDown + "\nG4 P" + penMoveTime + "; Move Servo";
                tooloff = "M3S" + toolpathsInScene[j].userData.camPenUp + "\nG4 P" + penMoveTime + "; Move Servo";
              }
              ZClearance = 0;
            }

            if (toolpathsInScene[j].userData.camOperation.indexOf('Plasma') == 0) {
              toolon = "M3S" + $("#scommandscale").val();
              tooloff = "M5";
            }

            if (parseInt(Passes) && toolpathsInScene[j].userData.camOperation.indexOf('Laser') == 0) {
              var g = ""
              var gcode = generateGcode(j, toolpathsInScene[j].userData.inflated, Feedrate, Plungerate, SpindleRPM, LaserPower, rapidSpeed, toolon, tooloff, ZClearance, false, PlasmaIHS, rampplunge);
              for (k = 0; k < Passes; k++) {
                g += '; Pass ' + k + "\n"
                g += gcode
              }
              toolpathsInScene[j].userData.gcode = g;
            } else {
              toolpathsInScene[j].userData.gcode = generateGcode(j, toolpathsInScene[j].userData.inflated, Feedrate, Plungerate, SpindleRPM, LaserPower, rapidSpeed, toolon, tooloff, ZClearance, false, PlasmaIHS, rampplunge);
            }



            $("#savetpgcode").removeClass("disabled");
            $("#exportGcodeMenu").removeClass("disabled");

            //   var template = `
            // <form class="form-horizontal">
            // 	<label for="gcode` + i + `" class="control-label">` + toolpathsInScene[j].name + `</label>
            // 	<textarea id="gcode` + i + `" spellcheck="false" style="width: 100%; height: 80px;" placeholder="processing..." disabled></textarea>
            // </form>`
            //   $('#gcodejobs').append(template);
            $('#gcode' + i).val(toolpathsInScene[j].userData.gcode);
          }
        }


      }

      var startgcode = document.getElementById('startgcode').value;
      $('#startgcodefinal').val(startgcode)
      var endgcode = document.getElementById('endgcode').value;
      $('#endgcodefinal').val(endgcode);

      // openGCodeFromText()
      parseGcodeInWebWorker()

    }, 100);

  } else {
    var message = `Toolpath Error: No Toolpaths added yet.  You need to select some entities, add them to a new toolpath, and configure the toolpath, before generating G-Code`
    Metro.toast.create(message, null, 4000, 'bg-red');
  }
}

function generateGcode(index, toolpathGrp, cutSpeed, plungeSpeed, spindleRpm, laserPwr, rapidSpeed, toolon, tooloff, clearanceHeight, zoffset, PlasmaIHS, rampplunge) {

  // Calculate Correct S Value
  //laserPwr // 0-100%

  var laserPwr = laserPwr / 100 * parseInt($('#scommandscale').val());



  // empty string to store gcode
  var g = "";
  g += "; Operation " + index + ": " + toolpathsInScene[index].userData.camOperation + "\n";
  if (toolpathsInScene[j].userData.camOperation.indexOf('CNC') == 0 || toolpathsInScene[j].userData.camOperation.indexOf('Drill') == 0) {
    g += "; Endmill Diameter: " + toolpathsInScene[index].userData.camToolDia + "\n";
  } else if (toolpathsInScene[j].userData.camOperation.indexOf('Plasma') == 0) {
    g += "; Plasma Kerf: " + toolpathsInScene[index].userData.camPlasmaKerf + "\n";
  } else if (toolpathsInScene[j].userData.camOperation.indexOf('Laser') == 0) {
    g += "; Laser Spot Diameter: " + toolpathsInScene[index].userData.camSpotSize + "\n";
  } else if (toolpathsInScene[j].userData.camOperation.indexOf('Drag') == 0) {
    g += "; Drag Knife Swivel Offset: " + toolpathsInScene[index].userData.camDragOffset + "\n";
  } else if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
    g += "; Pen Diameter: " + toolpathsInScene[index].userData.camToolDia + "\n";
  }

  if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
    if (toolpathsInScene[j].userData.plotterType == "Z-Axis") {
      clearanceHeight = toolpathsInScene[j].userData.camPenUpZ;
    }
  }


  // Optimise gcode, send commands only when changed
  var isToolOn = false;
  var isAtClearanceHeight = false;
  var isFeedrateSpecifiedAlready = false;
  var isSeekrateSpecifiedAlready = false;
  var lastxyz = false;

  // CNC: Pocket "stay down" linking (camLinkLoops == "Yes"): successive pocket
  // rings are cut inside-out on the same pass, and the strip between two
  // neighbouring rings is only a stepover wide (< tool diameter) and has
  // already been cleared by the previous ring. So instead of retracting to the
  // clearance height and re-plunging for every ring, the head moves across at
  // working feed on the current depth. The retract is kept before the first
  // ring, after the last ring of the operation, and between operations.
  var pocketLinkLoops = toolpathsInScene[j].userData.camOperation == "CNC: Pocket" &&
    toolpathsInScene[j].userData.camLinkLoops == "Yes";

  //todo: settings applet
  var g0 = $("#g0command").val();
  var g1 = $("#g1command").val();
  var sOnSeperateLine = $("#scommandnewline").is(":checked"); // Marlin, Stepcraft, Mach3, LinuxCNC
  var s = $("#scommand").val(); // or Stepcraft:  M10 Qxxx, or LinuxCNC/Mach3: M67 E(PWMSigNo) Qxxx \n G1 Move \n M68 E(PWMSigNo) Q0
  var sScale = $("#scommandscale").val()
  var IHScommand = document.getElementById('ihsgcode').value; // or "G0 " + clearanceHeight + "\nG38.2 Z-30 F100\nG10 P2 L1 Z0" // Plasma IHS

  if (!toolpathGrp) {
    var message = `Toolpath Error: One or more of your toolpaths is not configured.  You need to configure the toolpaths (toolpath-` + index + `), before generating G-Code`
    Metro.toast.create(message, null, 4000, 'bg-red');
    $("#generatetpgcode").html("<i class='fa fa-cubes' aria-hidden='true'></i> Generate G-Code");
    $("#generatetpgcode").prop('disabled', false);
    $("#generatetpgcode").addClass('success');
    $('#gcodesavebtn2').removeClass('disabled');
    $('#gcodesavebtn2').addClass('primary');
  } else {
    console.log(toolpathGrp)

    if (localStorage.getItem("hasSpindle") == 'true') {
      if (toolpathsInScene[index].userData.camOperation.indexOf('CNC') == 0 || toolpathsInScene[index].userData.camOperation.indexOf('Drill') == 0) {
        g += `M3 S` + spindleRpm + `; Start Spindle\n`
        g += `G4 P8; Wait 8 seconds for spindle to spin up to speed\n`
      }
    }

    if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
      g += tooloff;
    }




    toolpathGrp.traverse(function(child) {
      var toolDia = toolpathGrp.userData.toolDia;
      if (toolDia < 0) {
        toolDia = toolDia * -1
      }
      // console.log(toolpathGrp);
      if (child.type == "Line") {
        //console.log(child)
        var xpos_offset = child.position.x;
        var ypos_offset = child.position.y;
        // let's create gcode for all points in line

        // Find longest segment
        // console.log("Vertices before optimise: ", child.geometry.vertices)

        if (child.geometry.vertices.length > 2 && child.geometry.vertices[0].x === child.geometry.vertices[child.geometry.vertices.length - 1].x && child.geometry.vertices[0].y === child.geometry.vertices[child.geometry.vertices.length - 1].y) {
          //console.log("Setting Closed: ", child)
          child.userData.closed = true;
        } else {
          //console.log("Setting NonClosed: ", child)
          child.userData.closed = false;
        }

        // console.log(child.userData)

        if (child.geometry.vertices.length > 2) {
          var isPlasma = toolpathsInScene[j].userData.camOperation.indexOf('Plasma') == 0;
          if (!child.userData.closed && !isPlasma) {
            var bestSegment = indexOfMax(child.geometry.vertices)
            var bestSegment = child.geometry.vertices.slice(0)
            // console.log('longest section' + bestSegment)
            var clone = child.geometry.vertices.slice(0);
            clone.splice(-1, 1) // remove the last point (as its the "go back to first point"-point which will just be a duplicate point after rotation)
            var optimisedVertices = clone.rotateRight(bestSegment)
            optimisedVertices.push(optimisedVertices[0]) // add back the "go back to first point"-point - from the new first point
            console.log("Vertices after optimise: ", optimisedVertices)
          } else if (child.userData.closed && !isPlasma) {
            // Closed contour: a closed loop can be entered at any of its vertices,
            // so rotate its vertices to start at the one closest to the current
            // head position (where the previous contour, or the previous toolpath,
            // ended) - this minimises the rapid move to its entry point.
            // Plasma is excluded: its closed contours must keep starting at the
            // lead-in attachment point.
            var clone = child.geometry.vertices.slice(0);
            var head = lastxyz ? {
              x: parseFloat(lastxyz.x),
              y: parseFloat(lastxyz.y)
            } : gcodeLastHead;
            if (!head) {
              // First contour of the very first toolpath of the run: the head
              // is still parked at the machine origin (0, 0), so enter the
              // loop at the vertex closest to the origin to minimise the
              // initial rapid (empty) move.
              head = {
                x: 0,
                y: 0
              };
            }
            var entryIndex = indexOfVertexClosestTo(clone, head.x, head.y);
            if (entryIndex > 0) {
              clone.splice(-1, 1) // remove the duplicated "go back to first point"-point before rotating
              clone = clone.rotateRight(entryIndex)
              clone.push(clone[0]) // close the contour again, from the new first point
            }
            var optimisedVertices = clone;
          } else {
            var optimisedVertices = child.geometry.vertices.slice(0)
          }

        } else {
          var optimisedVertices = child.geometry.vertices.slice(0)
        }

        for (i = 0; i < optimisedVertices.length; i++) {


          // Convert to World Coordinates

          if (i == 0) {
            //g += "; Starting " + child.name + ": Closed?:" + child.userData.closed + "\n";
            var localPt2 = optimisedVertices[i + 1]; // The next point - used for ramp plunges
            var worldPt2 = toolpathGrp.localToWorld(localPt2.clone()); // The next point - used for ramp plunges
            var xpos2 = worldPt2.x // The next point - used for ramp plunges
            var ypos2 = worldPt2.y // The next point - used for ramp plunges
            if (child.geometry.type == "CircleGeometry") {
              xpos2 = (xpos2 + xpos_offset);
              ypos2 = (ypos2 + ypos_offset);
            }
            var zpos2 = worldPt2.z;
            if (zoffset) {
              zpos2 = zpos2 - zoffset;
            }
          }
          var localPt = optimisedVertices[i];
          var worldPt = toolpathGrp.localToWorld(localPt.clone());
          var xpos = worldPt.x
          var ypos = worldPt.y
          if (child.geometry.type == "CircleGeometry") {
            xpos = (xpos + xpos_offset);
            ypos = (ypos + ypos_offset);
          }
          var zpos = worldPt.z;
          if (zoffset) {
            zpos = zpos - zoffset;
          }


          // console.log(i, xpos, ypos, zpos)
          // First Move To
          if (i == 0) {
            // console.log("First Point", xpos, ypos, zpos, optimisedVertices[i]);
            // first point in line where we start lasering/milling

            // calc g0 rate
            var seekrate;
            if (isSeekrateSpecifiedAlready) {
              seekrate = "";
            } else {
              // console.log('Rapid Speed: ', rapidSpeed);
              if (rapidSpeed) {
                seekrate = " F" + rapidSpeed;
                isSeekrateSpecifiedAlready = true;
              } else {
                seekrate = "";
              }
            }

            var linkedToRing = false;
            if (pocketLinkLoops && lastxyz && !isAtClearanceHeight &&
                (lastxyz.x != xpos.toFixed(4) || lastxyz.y != ypos.toFixed(4))) {
              // Linked transition to this ring (only CNC: Pocket with
              // "Link Loops" enabled): the stepover strip to cross was already
              // cleared by the previous ring, so stay down. If this ring is cut
              // at a different depth than where the head stands, first move Z
              // at plunge feed - the vertical move happens in the previous
              // ring's end column, which is already cut open to its full depth.
              // Then link across at cut feed on this ring's working depth; the
              // ring's cutting points below continue from there with no
              // clearance hop and no fresh plunge.
              if (lastxyz.z != zpos.toFixed(4)) {
                g += g1 + " F" + plungeSpeed + " Z" + zpos.toFixed(4) + "; Move to link depth\n";
              }
              g += g1 + " F" + cutSpeed;
              g += " X" + xpos.toFixed(4) + " Y" + ypos.toFixed(4) + " Z" + zpos.toFixed(4);
              if (localStorage.getItem("hasSpindle") == 'true') {
                if (toolpathsInScene[index].userData.camOperation.indexOf('CNC') == 0 || toolpathsInScene[index].userData.camOperation.indexOf('Drill') == 0) {
                  g += " " + s + spindleRpm + "\n";
                } else {
                  g += " " + s + laserPwr + "\n";
                }
              } else {
                g += " " + s + laserPwr + "\n";
              }
              isAtClearanceHeight = false;
              linkedToRing = true;
            } else if (lastxyz.x == xpos.toFixed(4) && lastxyz.y == ypos.toFixed(4)) {
              // console.log("No need to plunge, can stay at z " + lastxyz.z)
            } else {
              // move to clearance height, at first points XY pos
              if (!isAtClearanceHeight) {
                g += "\n" + g0 + " Z" + clearanceHeight + "; move to z-safe height\n"; // Position Before Plunge!
              }
              g += g0 + seekrate;
              g += " X" + xpos.toFixed(4) + " Y" + ypos.toFixed(4) + "\n"; // Move to XY position

              if (toolpathsInScene[j].userData.camOperation.indexOf('Plasma') == 0) {
                // then plunge at G0 to Z0 (No need to go slow, air)
                //g += "\n" + g0 + " Z0\n"; // G0 to Z0 then Plunge!

                // if the tool is not on, we need to turn it on
                if (!isToolOn) {
                  if (PlasmaIHS == "Yes") {
                    // console.log("PlasmaIHS")
                    g += IHScommand + "\n";
                  }

                  g += "\n" + g0 + " Z" + toolpathsInScene[j].userData.camPlasmaPierceHeight + "; Move to Pierce Height\n"; // Move to Pierce Height

                  if (toolon) {
                    g += toolon
                    g += '; Tool On\n'
                  } else {
                    // Nothing - most of the firmwares use G0 = move, G1 = cut and doesnt need a toolon/tooloff command
                  };
                  isToolOn = true;

                  if (toolpathsInScene[j].userData.camPlasmaPierceDelay != 0) {
                    g += "G4 P" + toolpathsInScene[j].userData.camPlasmaPierceDelay + "; Pierce Delay\n"
                  }

                }


              } else if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
                if (!isToolOn) {
                  if (toolon) {
                    g += toolon
                    g += '; Tool On\n'
                  } else {
                    // Nothing - most of the firmwares use G0 = move, G1 = cut and doesnt need a toolon/tooloff command
                  };
                  isToolOn = true;
                }
              } else {
                // then plunge at G0 to Z0 (No need to go slow, air)
                g += "\n" + g0 + " Z0\n"; // G0 to Z0 then Plunge!
              }
            }



            // then G1 plunge into material if not a pen
            // (skipped when the ring was reached via a stay-down link move:
            // the head is already at the ring's working depth)

            if (!linkedToRing && !toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
              if (!rampplunge) {
                // console.log("Direct Plunge")
                g += g1 + " F" + plungeSpeed + " Z" + zpos.toFixed(4) + "; Direct Plunge\n "; // Plunge!!!!
              } else {
                // console.log("Ramp Plunge")
                // console.log(xpos, xpos2, ypos, ypos2)
                var d = distanceFormula(xpos, xpos2, ypos, ypos2)
                if (d > (toolDia * 5)) {
                  // console.log("Ramp Plunge: Long enough")
                  // We can do ramp in our own little space - easiest
                  var deltaX = xpos2 - xpos;
                  var deltaY = ypos2 - ypos;
                  // get the line angle
                  var ang = Math.atan2(deltaY, deltaX);
                  // convert it to degrees for later math with addDegree
                  ang = ang * 180 / Math.PI;

                  var npt = [xpos, ypos]
                  npt = newPointFromDistanceAndAngle(npt, ang, (toolDia * 5));
                  if (lastxyz.z) {
                    var zdelta = zpos - lastxyz.z;
                  } else {
                    var zdelta = zpos - 0;
                  }
                  // console.log(zdelta)
                  if (lastxyz.z) {
                    g += "\n" + g0 + " Z" + lastxyz.z + "; Position for Plunge\n "; // G0 to Z0 then Plunge!
                  } else {
                    g += "\n" + g0 + " Z" + 0 + "; Position for Plunge\n"; // G0 to Z0 then Plunge!
                  }
                  g += g1 + " F" + plungeSpeed;
                  g += " X" + npt[0].toFixed(4) + " Y" + npt[1].toFixed(4) + " Z" + (zpos - (zdelta / 2)).toFixed(4) + "\n"; // Move to XY position
                  g += g1 + " F" + plungeSpeed;
                  g += " X" + xpos.toFixed(4) + " Y" + ypos.toFixed(4) + " Z" + zpos.toFixed(4) + "\n"; // Move to XY position
                } else {
                  console.error("Ramp Plunge: Too short:" + d)
                  // Too short, either include next segment or something else
                }
                // g += g1 + " F" + feedrate
                // g += " X" + xpos.toFixed(4) + " Y" + ypos.toFixed(4) + "\n"; // Move to XY position
                // g += g1 + " F" + plungeSpeed + " Z" + zpos.toFixed(4) + "\n"; // Plunge!!!!
              }
              isAtClearanceHeight = false;
            }

          } else {
            // console.log("Subsequent Point", xpos, ypos, zpos, optimisedVertices[i]);
            // we are in a non-first line so this is normal moving

            // do g1 @ feedrate move
            var feedrate;
            if (isFeedrateSpecifiedAlready) {} else {
              // console.log('Cut Speed: ', cutSpeed);
              if (cutSpeed) {
                feedrate = " F" + cutSpeed;
                isFeedrateSpecifiedAlready = true;
              } else {
                feedrate = "";
              }
            }

            if (toolpathsInScene[j].userData.camOperation.indexOf('Pen') == 0) {
              g += g1 + feedrate;
              g += " X" + xpos.toFixed(4);
              g += " Y" + ypos.toFixed(4);
              //g += " Z" + zpos.toFixed(4) + "\n"; // Don't use Z from toolpath, use Z from pen up/down toolon/tooloff commands
              g += "\n";
            } else if (sOnSeperateLine) {
              g += s + laserPwr + "\n";
              g += g1 + feedrate;
              g += " X" + xpos.toFixed(4);
              g += " Y" + ypos.toFixed(4);
              g += " Z" + zpos.toFixed(4) + "\n";
            } else {
              g += g1 + feedrate;
              g += " X" + xpos.toFixed(4);
              g += " Y" + ypos.toFixed(4);
              g += " Z" + zpos.toFixed(4);

              if (localStorage.getItem("hasSpindle") == 'true') {
                if (toolpathsInScene[index].userData.camOperation.indexOf('CNC') == 0 || toolpathsInScene[index].userData.camOperation.indexOf('Drill') == 0) {
                  g += " " + s + spindleRpm + "\n";
                }
              } else {
                g += " " + s + laserPwr + "\n";
              }


            }
            // end move
          }
          lastxyz = {
            x: xpos.toFixed(4),
            y: ypos.toFixed(4),
            z: zpos.toFixed(4)
          }
        } //end child

        // make feedrate not have to be specified again on next line if there is one already
        isFeedrateSpecifiedAlready = false;
        isToolOn = false;

        // tool off
        if (tooloff) {
          g += tooloff
          g += '; Tool Off\n'
        }
      } // end inflatepate/pocket/entity
      // move to clearance height, at first points XY pos
    });
  }
  if (!isAtClearanceHeight) {
    g += "; retracting back to z-safe";
    g += "\n" + g0 + " Z" + clearanceHeight + "\n"; // Position Before Plunge!
  }
  // remember where the head ended (the retract to z-safe does not move XY), so
  // the next toolpath can start its first closed contour as close as possible
  if (lastxyz) {
    gcodeLastHead = {
      x: parseFloat(lastxyz.x),
      y: parseFloat(lastxyz.y)
    };
  }
  // console.log("Generated gcode. length:", g.length);
  return g;
};

function prepgcodefile() {
  var startgcode = document.getElementById('startgcode').value;
  var endgcode = document.getElementById('endgcode').value;
  var g = "; GCODE Generated by cam.openbuilds.com on " + date.yyyymmdd() + " \nG21 ; mm-mode\n"
  if (startgcode) {
    g += startgcode;
    g += "\n";
  }
  for (j = 0; j < toolpathsInScene.length; j++) {
    if (toolpathsInScene[j].userData.visible) {
      if (typeof(toolpathsInScene[j].userData.gcode) != "undefined") {
        g += toolpathsInScene[j].userData.gcode;
      } else {
        console.log(toolpathsInScene[j].name + ' does not have valid gcode yet');
      }
    }
  }
  g += "\n";
  if (endgcode) {
    g += endgcode;
  }

  return g;
}