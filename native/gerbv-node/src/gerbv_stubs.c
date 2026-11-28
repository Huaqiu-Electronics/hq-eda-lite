/**
 * 无 GTK/UI 的 stub + 从 gerbv.c 抽出的坐标变换/属性复制（供 duplicate_image）。
 */
#include "gerbv.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

void free_amacro(gerbv_amacro_t* amacro) {
    (void)amacro;
}

void gerbv_attribute_destroy_HID_attribute(gerbv_HID_Attribute* attributeList, int n_attr) {
    int i;
    for (i = 0; i < n_attr; i++) {
        if ((attributeList[i].type == HID_String || attributeList[i].type == HID_Label)
            && attributeList[i].default_val.str_value != NULL) {
            free(attributeList[i].default_val.str_value);
        }
    }
    if (attributeList != NULL) free(attributeList);
}

gerbv_HID_Attribute* gerbv_attribute_dup(gerbv_HID_Attribute* attributeList, int n_attr) {
    gerbv_HID_Attribute* nl;
    int i;
    if (n_attr <= 0 || attributeList == NULL) return NULL;
    nl = (gerbv_HID_Attribute*)malloc((size_t)n_attr * sizeof(gerbv_HID_Attribute));
    if (nl == NULL) {
        fprintf(stderr, "malloc failed in gerbv_attribute_dup\n");
        exit(1);
    }
    for (i = 0; i < n_attr; i++) {
        if (attributeList[i].type == HID_String || attributeList[i].type == HID_Label) {
            nl[i] = attributeList[i];
            if (attributeList[i].default_val.str_value != NULL)
                nl[i].default_val.str_value = strdup(attributeList[i].default_val.str_value);
            else
                nl[i].default_val.str_value = NULL;
        } else {
            nl[i] = attributeList[i];
        }
    }
    return nl;
}

const char* gerbv_interpolation_name(gerbv_interpolation_t interp) {
    static const char* names[] = {
        "1X linear", "10X linear", "0.1X linear", "0.01X linear", "CW circular",
        "CCW circular", "poly area start", "poly area stop", "deleted",
    };
    if (interp >= 0 && (size_t)interp < sizeof(names) / sizeof(names[0])) return names[interp];
    return "<undefined>";
}

void gerbv_rotate_coord(double* x, double* y, double rad) {
    double x0 = *x;
    *x = x0 * cos(rad) - *y * sin(rad);
    *y = x0 * sin(rad) + *y * cos(rad);
}

void gerbv_transform_coord(double* x, double* y, const gerbv_user_transformation_t* trans) {
    *x = trans->scaleX * *x;
    *y = trans->scaleY * *y;
    gerbv_rotate_coord(x, y, trans->rotation);
    if (trans->mirrorAroundY) *x = -*x;
    if (trans->mirrorAroundX) *y = -*y;
    *x += trans->translateX;
    *y += trans->translateY;
}

void gerbv_stats_destroy(gerbv_stats_t* stats) {
    if (stats) g_free(stats);
}

void gerbv_drill_stats_destroy(gerbv_drill_stats_t* stats) {
    if (stats) g_free(stats);
}
