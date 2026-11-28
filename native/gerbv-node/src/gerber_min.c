/**
 * 从 efa/gerbv gerber.c 抽出的最小子集：创建 aperture/net + bbox 更新（单位 inch，无 cairo）。
 */
#include "gerbv.h"
#include "gerber.h"
#include <math.h>
#include <stdlib.h>

gerbv_net_t*
gerber_create_new_net(gerbv_net_t* currentNet, gerbv_layer_t* layer, gerbv_netstate_t* state) {
    gerbv_net_t* newNet = g_new0(gerbv_net_t, 1);
    currentNet->next = newNet;
    if (layer)
        newNet->layer = layer;
    else
        newNet->layer = currentNet->layer;
    if (state)
        newNet->state = state;
    else
        newNet->state = currentNet->state;
    return newNet;
}

gboolean
gerber_create_new_aperture(
    gerbv_image_t* image, int* indexNumber, gerbv_aperture_type_t apertureType, gdouble parameter1, gdouble parameter2
) {
    int i;
    for (i = APERTURE_MIN; i < APERTURE_MAX; i++) {
        if (image->aperture[i] == NULL) {
            image->aperture[i] = g_new0(gerbv_aperture_t, 1);
            image->aperture[i]->type = apertureType;
            image->aperture[i]->parameter[0] = parameter1;
            image->aperture[i]->parameter[1] = parameter2;
            *indexNumber = i;
            return TRUE;
        }
    }
    return FALSE;
}

void
gerber_update_image_min_max(
    gerbv_render_size_t* boundingBox, double repeat_off_X, double repeat_off_Y, gerbv_image_t* image
) {
    image->info->min_x = MIN(image->info->min_x, boundingBox->left);
    image->info->min_y = MIN(image->info->min_y, boundingBox->bottom);
    image->info->max_x = MAX(image->info->max_x, boundingBox->right + repeat_off_X);
    image->info->max_y = MAX(image->info->max_y, boundingBox->top + repeat_off_Y);
}

void
gerber_update_min_and_max(
    gerbv_render_size_t* boundingBox, gdouble x, gdouble y, gdouble apertureSizeX1, gdouble apertureSizeX2,
    gdouble apertureSizeY1, gdouble apertureSizeY2
) {
    gdouble ourX1 = x - apertureSizeX1, ourY1 = y - apertureSizeY1;
    gdouble ourX2 = x + apertureSizeX2, ourY2 = y + apertureSizeY2;
    boundingBox->left = MIN(boundingBox->left, ourX1);
    boundingBox->left = MIN(boundingBox->left, ourX2);
    boundingBox->right = MAX(boundingBox->right, ourX1);
    boundingBox->right = MAX(boundingBox->right, ourX2);
    boundingBox->bottom = MIN(boundingBox->bottom, ourY1);
    boundingBox->bottom = MIN(boundingBox->bottom, ourY2);
    boundingBox->top = MAX(boundingBox->top, ourY1);
    boundingBox->top = MAX(boundingBox->top, ourY2);
}
